# Network bytes: tickets

This board turns [`docs/reports/2026-12-11-network-bytes-review.md`](../../docs/reports/2026-12-11-network-bytes-review.md) into tickets. The report holds the analysis, the sizes and the evidence for each finding. Each file here is one change: its goal, the finding it covers, a checklist, tests, the invariants it must keep, its decisions and a record of the work.

- **Status:** in progress. Written 2026-12-11. On 2026-12-12 batches 7 and 8 (without 2037) set five tickets `done` and three `blocked` on the user's decision (3001, 3002, 3011). On 2026-12-22 the user approved 3001 and 3002, which are now `in-progress`; every other ticket is not started. On 2026-12-26 batch 12 built 3005, which stays `in-progress` for one criterion: an app ended within a second or two of loading its files requests them again.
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
- **One batch, one pipeline, one pull request.** Tickets are one change each so each can be read, dropped or reordered alone. They are grouped into [batches](#batches), because every pipeline runs the full validation: small tickets by kind, larger ones by the files they share. Commit each ticket separately inside the batch. The validated backend fixes series has two ticket-specific test follow-ups: 1006 (`f745b19a5` and `f25c5530b`) and 1008 (`e6fa81c68` and `11ea8f4d1`). Keep each pair together when reverting or selecting changes from that series. The review retains the validated commit and both pairs in history.
- **Ready.** A ticket is ready when every ticket in its *Depends on* column is `done` on `main` and nothing in [Do not run these in parallel](#do-not-run-these-in-parallel) is in progress.
- **Branches and PRs.** Put the IDs in the branch name and the PR title, for example branch `network-bytes-small-backend-fixes` and title `perf(backend): network bytes 1002, 1005–1009, 1013, 1014`.
- **Updating status.** A status change reaches `main` with the PR that does the work. That PR sets `status: done` in the ticket and in its row here, and updates the report line or doc the ticket names.
- **Dropping a finding.** If a re-check shows a finding is wrong or already fixed, set the ticket to `dropped` with a dated reason in Notes. Do not delete the file.
- **Never tick partial work.** Work outside a ticket's scope gets a new ticket with the next free ID in its phase.
- **Measure where the ticket says so.** The repository's rule is in [efficiency-harness.md](../../docs/development/efficiency-harness.md#rules-for-efficiency-changes): a small fix whose mechanism is plain ships without a measurement; a new wire form or transport gets a baseline first. Phase 1 needs none. Phase 2 and 3 tickets name theirs in the first work boxes.
- **Validation.** Follow the testing guide ("Choosing validation for a change"). Each ticket lists the scenario suites its area adds.
- **Paid provider calls.** No ticket's tests may make them. Where behaviour can only be judged on a real model, the ticket says so under *Needs live evidence or user approval*: ask the user first.

## Phases

| Phase | What it holds | Tickets |
| --- | --- | --- |
| 1, small and plain | A change confined to a few files, with no new wire form. No baseline needed. | 1001–1014 (14) |
| 2, medium | A new conditional answer, a new small mechanism or a build change. Most start with a count or a size as their baseline. | 2001–2037 (37) |
| 3, structural | A transport or protocol change, or one that reopens a decision on record. Each needs a baseline, and several need the user's decision. | 3001–3012 (12) |

## Batches

A batch is one pipeline and one pull request. The 63 tickets make 13 batches. Order inside a batch follows the IDs unless the note says otherwise, and each ticket is its own commit with its ID in the subject, so one can be reverted or dropped alone.

| # | Batch | Tickets | Sizes | Why together |
| --- | --- | --- | --- | --- |
| 1 | small backend fixes | [1005](1005-pr-batch-contexts-only-when-due.md), [1006](1006-background-fetch-without-tags.md), [1007](1007-lean-tool-schemas.md), [1008](1008-lean-environment-naming-run.md), [1009](1009-conditional-small-outbound-reads.md), [1013](1013-identity-for-host-bridges.md), [1014](1014-watched-pr-sweep-only-when-notifying.md) | 7 S | Seven small, separate backend changes with no new wire form: outbound GitHub, git and npm traffic, published tool schemas, the naming run and bridge fetch headers. |
| 2 | small client and package fixes | [1001](1001-draft-saves-without-image-previews.md), [1003](1003-desktop-package-without-maps-and-declarations.md), [1004](1004-compress-ttf-static-files.md), [1010](1010-seed-annotation-asset-cache.md), [1011](1011-electron-languages.md), [1012](1012-narrower-small-reads.md), [2025](2025-hosted-landing-page-assets.md) | 7 S | Seven small changes to what a client sends or downloads and to what the desktop package holds. The new command arguments are optional and require no protocol domain bump. |
| 3 | backend polls and caches | [2029](2029-terminal-pr-discovery-batched.md), [2033](2033-change-evidence-pulled-when-it-moves.md), [2034](2034-idle-backoff-for-every-observed-bridge.md), [2035](2035-discovery-reads-follow-command-revision.md), [2036](2036-tools-list-cached-per-scope.md) | 4 S, 1 M | Requests the backend repeats on a timer to its bridges and to GitHub, each given a revision, a cache or a back-off. Mostly loopback request counts. |
| 4 | transcript and session reads | [2004](2004-unread-acknowledged-without-forced-snapshot.md), [2005](2005-history-reconciliation-names-rows.md), [2006](2006-lean-live-update-envelope.md), [2007](2007-opening-history-page-once.md), [2008](2008-derive-message-content-from-text-parts.md), [2009](2009-live-message-ids-as-a-splice.md), [2010](2010-session-state-delta.md), [2011](2011-discovery-per-section-tokens.md), [3004](3004-push-read-floor-under-data-saving.md) | 3 S, 6 M | All edit `useNativeAgentSession.ts` and the backend's progressive answers, so they cannot run side by side anyway. The read-trigger tickets (2004, 2005, 2007, 2011) come first, then the negotiated delta version: 2006 defines it and 2008 to 2010 add to it. 3004 joins only once the user has decided it; otherwise it is dropped from the pull request. |
| 5 | renderer recurring reads | [2001](2001-workflow-record-reads-follow-what-changed.md), [2002](2002-kanban-board-conditional-and-lighter.md), [2012](2012-manifest-check-without-wasted-snapshots.md), [2013](2013-pane-layout-selection-intent.md), [2014](2014-files-panel-one-request-per-tick.md) | 1 S, 4 M | The same pattern in the renderer's resource handlers: a conditional or narrower answer for something the client already holds. |
| 6 | federation summaries and polls | [1002](1002-node-summary-rows-without-opening-prompts.md), [2003](2003-conditional-node-summaries.md), [2015](2015-fewer-idle-requests-per-leaf.md), [2016](2016-batched-node-timers-per-window.md) | 2 S, 2 M | The command node's read model and its timers per leaf. 1002 moved here from small backend fixes on 2026-12-12 and lands first, so 2003, which depends on it, follows in the same branch. |
| 7 | gateway transport and compression | [2017](2017-compressed-or-binary-request-bodies.md), [2019](2019-compress-responses-without-a-length.md), [2037](2037-batch-invoke-for-bursts.md), [3001](3001-terminal-websocket-compression.md), [3002](3002-tailnet-leaf-hop-compression.md), [3003](3003-streaming-compressor-pool.md) | 4 M, 2 L | All change the gateway's request, response and stream compression. 3003's heap figure comes first, because 2019 and 3002 spend the same memory. 3001 and 3002 reopen a decision on record and need their figures before code; if either is declined it is dropped from the pull request. 2037 goes last, after the reads it is meant to batch have been narrowed. |
| 8 | previews | [2018](2018-compress-private-origin-preview-responses.md), [3010](3010-preview-tunnel-frame-compression.md), [3011](3011-macos-preview-port-reuse.md) | 1 S, 1 M, 1 L | Service previews: the private-origin proxy, the tunnel and the external forward. |
| 9 | renderer build | [2020](2020-split-terminal-font-text-and-icons.md), [2021](2021-settings-page-split-by-section.md), [2022](2022-merge-micro-chunks.md), [2023](2023-highlight-worker-es-format.md), [3006](3006-stable-chunk-names-across-releases.md), [3012](3012-monaco-typescript-worker-on-demand.md) | 2 S, 4 M | All change `vite.config.ts` or the build output, so one build baseline serves them. 3012 joins only with the user's decision. |
| 10 | host downloads | [2026](2026-container-image-layer-order.md), [2027](2027-compressed-grok-download.md), [2028](2028-generate-precompressed-siblings-on-host.md) | 1 S, 2 M | What a host downloads to run: the desktop package, the container image and a toolchain. |
| 11 | CLI follow | [2024](2024-cli-transcript-follow-after-cursor.md) | 1 M | On its own: the published CLI and the public contract. |
| 12 | iOS asset cache | [3005](3005-ios-persistent-asset-cache.md) | 1 M | On its own: the iOS shell, and the startup split added by its pipeline ticket. The user approved it on 2026-12-24. |
| 13 | model requests | [2030](2030-artifact-guidance-in-one-place.md), [2031](2031-shared-sub-schemas-published-once.md), [2032](2032-goal-carrier-sends-changes.md), [3007](3007-coordinator-rules-sent-once.md), [3008](3008-deferred-tool-groups-for-up-front-providers.md), [3009](3009-cursor-instructions-once-per-agent.md) | 3 S, 2 M, 1 L | Text and schemas repeated in model requests. 1007 lands first, in small backend fixes. 3007 is the largest and goes last: it is the only one that needs the live coordinator suite, which the user approves. |

### Do not run these in parallel

- **gateway transport and compression** and **previews**: both edit the gateway's compression and proxy code.
- **model requests**, [1007](1007-lean-tool-schemas.md) and [2036](2036-tools-list-cached-per-scope.md): all edit `agent-tools.ts`.
- **renderer recurring reads** and **small client and package fixes**: both edit the renderer's resource sync files.

### What the larger batches cost

The maintainer chose on 2026-12-11 to merge three pairs of batches, taking 16 pull requests to 13 and accepting larger changes. Each now mixes a change that may be declined or delayed with ones that will not be:

- **transcript and session reads** holds a new negotiated wire form ([2006](2006-lean-live-update-envelope.md)) beside plain read-trigger fixes.
- **gateway transport and compression** holds the two decisions that reopen a compression choice ([3001](3001-terminal-websocket-compression.md), [3002](3002-tailnet-leaf-hop-compression.md)), which need figures first and two real machines to confirm.
- **model requests** holds [3007](3007-coordinator-rules-sent-once.md), which needs a paid run of the live coordinator suite.

To keep one ticket from holding back the rest, land each ticket as its own commit in the order the batch note gives, and when one is waiting on a figure, a decision or an approval, take it out of the pull request and give it its own later one. Record that in the ticket's Notes and its row here.

## Suggested order

1. **small backend fixes** and **small client and package fixes.** They hold all of phase 1 except [1002](1002-node-summary-rows-without-opening-prompts.md), which moved to **federation summaries and polls** on 2026-12-12, including the report's "small and plain" list, and need no decision beyond each ticket's own.
2. **gateway transport and compression.** [3003](3003-streaming-compressor-pool.md)'s heap figure first, then the two compression decisions ([3001](3001-terminal-websocket-compression.md) and [3002](3002-tailnet-leaf-hop-compression.md)), which reopen a choice made before a real link between two machines was weighed.
3. **Conditional and narrower reads.** **renderer recurring reads**, **federation summaries and polls** and **transcript and session reads**.
4. **Downloads.** **renderer build**, **host downloads**, then **iOS asset cache** once approved.
5. **model requests**, with the live checks the user approves.
6. **Any time.** **backend polls and caches**, **previews** and **CLI follow** depend on nothing above.

The gateway already records per-command request and response bytes in `/__orkestrator/metrics`. Reading that on a working profile for a few days would rank the recurring-read tickets by real use; no ticket here has a real-usage frequency.

## Phase 1: small and plain

| ID | Ticket | Status | Depends on | Findings | Size | Batch |
| --- | --- | --- | --- | --- | --- | --- |
| 1001 | [Composer: stop uploading image previews with every draft save](1001-draft-saves-without-image-previews.md) | done | — | T-1 | S | small client and package fixes |
| 1002 | [Federation: node summary reads omit settled opening prompts](1002-node-summary-rows-without-opening-prompts.md) | done | — | F-2 (opening prompts) | S | federation summaries and polls (moved from small backend fixes on 2026-12-12) |
| 1003 | [Release: leave source maps and type declarations out of the desktop package](1003-desktop-package-without-maps-and-declarations.md) | done | — | R-1 | S | small client and package fixes |
| 1004 | [Static files: compress TrueType fonts](1004-compress-ttf-static-files.md) | done | — | A-5 | S | small client and package fixes |
| 1005 | [GitHub: the pull request batch asks for check contexts only when a rollup is due](1005-pr-batch-contexts-only-when-due.md) | done | — | X-1 | S | small backend fixes |
| 1006 | [Git: background fetches skip tags](1006-background-fetch-without-tags.md) | done | — | X-2 | S | small backend fixes |
| 1007 | [Agent tools: publish lean schemas in the tool lists](1007-lean-tool-schemas.md) | done | — | M-2 (schema bounds) | S | small backend fixes |
| 1008 | [Environment naming uses the lean one-shot run](1008-lean-environment-naming-run.md) | done | — | X-5 | S | small backend fixes |
| 1009 | [Outbound: conditional update, range and dependency reads](1009-conditional-small-outbound-reads.md) | done | — | X-6 | S | small backend fixes |
| 1010 | [Annotations: the window that uploads a capture does not download it again](1010-seed-annotation-asset-cache.md) | done | — | V-5 | S | small client and package fixes |
| 1011 | [Release: ship only the Electron locales the app uses](1011-electron-languages.md) | done | — | R-6 | S | small client and package fixes |
| 1012 | [Renderer: three reads ask for less](1012-narrower-small-reads.md) | done | — | P-8 | S | small client and package fixes |
| 1013 | [Bridges: do not ask host bridges for gzip on loopback](1013-identity-for-host-bridges.md) | done | — | B-4 | S | small backend fixes |
| 1014 | [GitHub: the watched pull request sweep reads only when someone is notified](1014-watched-pr-sweep-only-when-notifying.md) | done | — | X-3 | S | small backend fixes |

## Phase 2: medium

| ID | Ticket | Status | Depends on | Findings | Size | Batch |
| --- | --- | --- | --- | --- | --- | --- |
| 2001 | [Workflows: a transcript checkpoint does not make every client re-read the control record](2001-workflow-record-reads-follow-what-changed.md) | done | — | P-1 | M | renderer recurring reads |
| 2002 | [Kanban: a conditional board read with body-free rows](2002-kanban-board-conditional-and-lighter.md) | done | — | P-2 | M | renderer recurring reads |
| 2003 | [Federation: node summaries answer unchanged, send icons by hash and re-read one project](2003-conditional-node-summaries.md) | done | [1002](1002-node-summary-rows-without-opening-prompts.md) | F-2 (conditional reads, icons, per-project) | M | federation summaries and polls |
| 2004 | [Transcripts: acknowledge unread results without a forced snapshot](2004-unread-acknowledged-without-forced-snapshot.md) | done | — | T-2 | M | transcript and session reads |
| 2005 | [Transcripts: a history reconciliation re-reads the rows that changed](2005-history-reconciliation-names-rows.md) | blocked | — | T-3 | M | transcript and session reads |
| 2006 | [Transcripts: live-update answers omit what the base already says](2006-lean-live-update-envelope.md) | done | — | T-4, W-5 | M | transcript and session reads |
| 2007 | [Transcripts: the automatic opening history page loads once per session](2007-opening-history-page-once.md) | done | — | T-5 | S | transcript and session reads |
| 2008 | [Transcripts: assistant prose is sent once](2008-derive-message-content-from-text-parts.md) | done | [2006](2006-lean-live-update-envelope.md) | T-6 | M | transcript and session reads |
| 2009 | [Transcripts: the live id list changes by a splice](2009-live-message-ids-as-a-splice.md) | done | [2006](2006-lean-live-update-envelope.md) | T-7 | S | transcript and session reads |
| 2010 | [Transcripts: session state changes by field](2010-session-state-delta.md) | done | [2006](2006-lean-live-update-envelope.md) | T-8 | M | transcript and session reads |
| 2011 | [Discovery: a token per section, and one read at a time](2011-discovery-per-section-tokens.md) | blocked | — | P-4 | M | transcript and session reads |
| 2012 | [Resource sync: the five-minute check stops replaying applied changes](2012-manifest-check-without-wasted-snapshots.md) | done | — | P-5 | M | renderer recurring reads |
| 2013 | [Pane layout: a tab click sends a selection, not four layouts](2013-pane-layout-selection-intent.md) | done | — | P-6 | S | renderer recurring reads |
| 2014 | [Files panel: one conditional request per poll](2014-files-panel-one-request-per-tick.md) | done | — | P-7 | M | renderer recurring reads |
| 2015 | [Federation: fewer idle requests from a command node to each leaf](2015-fewer-idle-requests-per-leaf.md) | done | — | F-3 | M | federation summaries and polls |
| 2016 | [Federation: one lease renewal and one usage read per window](2016-batched-node-timers-per-window.md) | done | — | F-4 | S | federation summaries and polls |
| 2017 | [Gateway: large uploads stop travelling as uncompressed base64](2017-compressed-or-binary-request-bodies.md) | done | — | W-4, T-9 | M | gateway transport and compression |
| 2018 | [Previews: the private-origin proxy compresses identity text responses](2018-compress-private-origin-preview-responses.md) | done | — | V-2 | M | previews |
| 2019 | [Proxy and relay: compress compressible responses that declare no length](2019-compress-responses-without-a-length.md) | done | — | V-3 | M | gateway transport and compression |
| 2020 | [Renderer: split the terminal font into text and icon files](2020-split-terminal-font-text-and-icons.md) | done | — | A-2 | M | renderer build |
| 2021 | [Renderer: split the Settings chunk by section](2021-settings-page-split-by-section.md) | done | — | A-3 | M | renderer build |
| 2022 | [Renderer: merge chunks too small to be worth a request](2022-merge-micro-chunks.md) | done | — | A-6 | M | renderer build |
| 2023 | [Renderer: the highlight worker loads grammars on demand](2023-highlight-worker-es-format.md) | done | — | A-7 | S | renderer build |
| 2024 | [CLI: `session transcript --follow` reads only what is new](2024-cli-transcript-follow-after-cursor.md) | done | — | A-8 | M | CLI follow |
| 2025 | [Hosted site: a right-sized logo and its own stylesheet](2025-hosted-landing-page-assets.md) | done | — | A-9 | S | small client and package fixes |
| 2026 | [Container image: order layers so a CLI bump does not re-pull Chromium](2026-container-image-layer-order.md) | done | — | R-3 | M | host downloads |
| 2027 | [Toolchain: download Grok compressed if the vendor publishes it so](2027-compressed-grok-download.md) | done | — | R-4 | S | host downloads |
| 2028 | [Desktop package: generate the web client's compressed siblings on the host](2028-generate-precompressed-siblings-on-host.md) | blocked | — | R-5 | M | host downloads |
| 2029 | [Pull requests: finished environments stop costing one `gh` call each](2029-terminal-pr-discovery-batched.md) | done | — | X-4 | M | backend polls and caches |
| 2030 | [Model requests: artifact guidance is sent once](2030-artifact-guidance-in-one-place.md) | done | — | M-4 | S | model requests |
| 2031 | [Model requests: update tools take a patch, not a second copy of the schema](2031-shared-sub-schemas-published-once.md) | done | — | M-5 | S | model requests |
| 2032 | [Goals: later iterations send what changed](2032-goal-carrier-sends-changes.md) | blocked | — | M-6 | S | model requests |
| 2033 | [Bridges: pull change evidence only when its cursor moved](2033-change-evidence-pulled-when-it-moves.md) | done | — | B-1 | S | backend polls and caches |
| 2034 | [Bridges: Cursor, Pi, Grok and Antigravity back off when idle](2034-idle-backoff-for-every-observed-bridge.md) | done | — | B-2 | S | backend polls and caches |
| 2035 | [Discovery: skip the bridge's command read while its revision holds](2035-discovery-reads-follow-command-revision.md) | done | — | B-3 | S | backend polls and caches |
| 2036 | [Agent MCP: `tools/list` is built once per scope](2036-tools-list-cached-per-scope.md) | done | — | B-5 | S | backend polls and caches |
| 2037 | [Gateway: one request for commands the client issues together](2037-batch-invoke-for-bursts.md) | done | [1012](1012-narrower-small-reads.md), [2013](2013-pane-layout-selection-intent.md), [2014](2014-files-panel-one-request-per-tick.md) | W-3 | M | gateway transport and compression |

## Phase 3: structural

| ID | Ticket | Status | Depends on | Findings | Size | Batch |
| --- | --- | --- | --- | --- | --- | --- |
| 3001 | [Terminal WebSocket: compress messages for leaf terminals](3001-terminal-websocket-compression.md) | in-progress | — | W-1 | L | gateway transport and compression |
| 3002 | [Federation: stop treating a tailnet leaf as a LAN for compression](3002-tailnet-leaf-hop-compression.md) | in-progress | — | F-1 | L | gateway transport and compression |
| 3003 | [Gateway: the busiest streams get the compressors](3003-streaming-compressor-pool.md) | done | — | W-2 | M | gateway transport and compression |
| 3004 | [Data saving: floor transcript-only reads at one a second](3004-push-read-floor-under-data-saving.md) | blocked | — | P-3 | S | transcript and session reads |
| 3005 | [iOS: keep static assets between launches](3005-ios-persistent-asset-cache.md) | in-progress | — | A-1 | M | iOS asset cache |
| 3006 | [Renderer: a release does not rename chunks whose bytes did not change](3006-stable-chunk-names-across-releases.md) | done | — | R-2 | M | renderer build |
| 3007 | [Coordinator: fixed rules go out once, not in every turn's message](3007-coordinator-rules-sent-once.md) | done | — | M-1 | L | model requests |
| 3008 | [Tool lists: rarely used groups behind find, describe and run](3008-deferred-tool-groups-for-up-front-providers.md) | blocked | [1007](1007-lean-tool-schemas.md) | M-2 (provider half) | M | model requests |
| 3009 | [Cursor: general instructions once per agent, not on every prompt](3009-cursor-instructions-once-per-agent.md) | done | — | M-3 | M | model requests |
| 3010 | [Previews: compress tunnel frames for a remote desktop](3010-preview-tunnel-frame-compression.md) | done | — | V-1 | L | previews |
| 3011 | [Previews: macOS tries the last port first](3011-macos-preview-port-reuse.md) | blocked | — | V-4 | S | previews |
| 3012 | [Editor: decide whether TypeScript files need Monaco's TypeScript worker](3012-monaco-typescript-worker-on-demand.md) | blocked | — | A-4 | S | renderer build |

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
| [3011](3011-macos-preview-port-reuse.md) | Reusing a preview origin on macOS, which keeps the previewed site's storage between opens. |
| [3012](3012-monaco-typescript-worker-on-demand.md) | Whether the file editor needs TypeScript completions. |
| [3007](3007-coordinator-rules-sent-once.md) | A run of the live coordinator suite, which makes paid provider calls. |
| [3008](3008-deferred-tool-groups-for-up-front-providers.md) | Paid model turns to check that agents find grouped tools. |
| [3009](3009-cursor-instructions-once-per-agent.md) | A paid Cursor session to check behaviour after compaction. |
| [2030](2030-artifact-guidance-in-one-place.md) | A paid model turn to check artifact output with one copy of the guidance. |
| [2032](2032-goal-carrier-sends-changes.md) | A paid model turn to validate short carriers once a provider guarantees objective retention through same-turn compaction. |
| [2025](2025-hosted-landing-page-assets.md) | Deploying the hosted site. |

Two real machines are needed to confirm [3001](3001-terminal-websocket-compression.md), [3002](3002-tailnet-leaf-hop-compression.md), [3010](3010-preview-tunnel-frame-compression.md) on a real link, and a physical iOS device for [3005](3005-ios-persistent-asset-cache.md). Each ticket says so under *Needs live evidence or user approval*.

## Decisions on record that a ticket reopens

| Ticket | Decision on record |
| --- | --- |
| [3001](3001-terminal-websocket-compression.md) | No `permessage-deflate` for the terminal WebSocket "while it is opt-in" ([remote-bandwidth.md](../../docs/development/remote-bandwidth.md)). |
| [3002](3002-tailnet-leaf-hop-compression.md) | The relay asks a LAN or tailnet leaf for `identity` ([remote-gateway.md](../../docs/architecture/remote-gateway.md#compression-and-terminal-transport)). |
| [3004](3004-push-read-floor-under-data-saving.md) | Push frames are change signals and a viewer reads up to once per frame; data saving "is kept as it is" ([push-events.md](../../docs/architecture/push-events.md)). |
| [2006](2006-lean-live-update-envelope.md) | The same push design, for the shape of a live-update answer. |
| [3005](3005-ios-persistent-asset-cache.md) | The iOS web session was ephemeral. The user approved keeping the app's own static files, and nothing else, on 2026-12-24 ([apps/ios/README.md](../../apps/ios/README.md#what-stays-on-the-device)). |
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
