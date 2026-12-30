# Rich transcripts and transcript artifacts

How agent responses render code, diagrams, tables, callouts, disclosures,
media, native charts, workflow snapshots and HTML artifacts, and how durable
artifacts are authored, verified, published and replayed. The specification
this implements is `docs/temp/rich-transcripts.md`; this file describes the
shipped design. Executable HTML specifics live in
[transcript-artifacts-runtime.md](transcript-artifacts-runtime.md).

## Two presentation paths

1. **Markdown text** (`TextPart` → `MessageMarkdown`) goes through a bounded
   react-markdown parse with AST plugins, then trusted native block
   components: `CodeBlock`, `MermaidBlock`, `RichTable`, `RichCallout`,
   `RichDetails`, `ChartFenceBlock`, media. Fences carry no publication
   identity and no backend authority.
2. **Transcript artifacts** are created through Orkestrator's ordinary agent
   tools, stored as immutable revisions, verified by a kind-specific receipt,
   published into a conversation's ledger, and rendered by `ArtifactPart`
   from a `type: "artifact"` transcript part.

Both share `RichBlockFrame` (error boundary, source fallback and, for the kinds
that keep a card, title and toolbar), the scoped view-state store, the render
scheduler and the copy / search conventions. HTML artifacts and charts are drawn
`bare`: they sit in the reply with no border, header or background. An HTML
artifact's actions (`ArtifactActionsMenu`) sit in their own row above it, at the
right, so they never cover a control the page puts in its corner. The row always
takes its space; its buttons appear while the pointer or focus is on the artifact,
and always where there is no hover: Stop or Run, Full screen, and a menu holding
the views, exports, side panel, verification details and diagnostics.

## Shared contracts (`packages/protocol`)

| Module | Contents |
| --- | --- |
| `rich-content-policy.ts` | Every limit in the specification's policy table. Tests import limits from here. |
| `chart-spec.ts` | Strict `ChartSpecV1` (bar, line, area, scatter, donut) with field-path diagnostics; strict JSON text parsing. |
| `chart-scene.ts`, `chart-svg.ts` | Deterministic scene model (domains, 1/2/5 ticks, geometry, legend, data rows), CSV, and self-contained SVG export. Used by the renderer and the backend validator. |
| `workflow-snapshot.ts` | `WorkflowSnapshotV1`, validation, deterministic role/id layout. |
| `transcript-artifacts.ts` | Kinds, refs, revision/operation/receipt/publication records, verification identity, errors, tool names, `orkestratorToolName`. |
| `transcript-artifacts-validation.ts` | Draft/probe/profile validation; `readTranscriptArtifactRef` (unsupported kinds and versions become placeholders). |
| `transcript-artifact-commands.ts` | UI command names and shapes. |
| `artifact-frame-channel.ts` | The four-message presentation channel, rate limiter, link normalization, in-frame runtime. |
| `artifact-host-ipc.ts` | Desktop live-host IPC contract. |
| `canonical-json.ts` | Canonical encoding for hashes; duplicate-key-rejecting JSON reader. |
| `css-resource-scan.ts` | Tokenizing scan for fetch-capable CSS (`url()`, escapes, `image-set`, `@import`). |
| `tabular-export.ts` | RFC 4180 CSV (exact and spreadsheet-safe), Markdown tables, safe fences. |

## Identity

`apps/web/src/lib/chat/rich-identity.ts` encodes tuples, never concatenated
strings:

- **Block view identity** `(backendId, environment, session, message,
  sourcePartId, stableBlockId)` keys view state and React identity. Streaming
  tokens do not change it.
- **Artifact occurrence identity** adds `(publicationId, artifactId,
  revision)`.
- **Cache identity** adds the content hash, renderer version, theme and
  display parameters. Highlight and Mermaid cache keys also carry the
  conversation scope (`richScopeKey`: backend, environment, session), so
  identical content in two environments or backends never shares a cached
  result; highlight keys also carry a font generation
  (`lib/chat/highlighter/font-generation.ts`, advanced on
  `document.fonts` `loadingdone`). Mermaid keys are scoped when the caller
  passes `useMermaidRenderOptions().options` to
  `peekMermaidPreview`/`requestMermaidPreview`; without it they fall back to
  the detached scope.

`backendId` comes only from the authenticated connection
(`transcript_artifact_capabilities`), provided by `RichTranscriptScopeContext`
in the native agent tab; `generation` changes when the provider session is
replaced so late responses from a discarded session are dropped.
`NativeMessage` provides `RichMessageContext`.

## Bounded client state

- `stores/richContentViewStore.ts`: disclosure, source/preview/data choice,
  wrap, expansion, hidden chart series and diagram viewport, keyed by scoped
  identity. At most 500 inactive entries (LRU), mounted entries bounded
  separately (200), pins bounded (50) with the displaced pin reported to the
  caller. `clearPrefixes` removes one conversation's entries. Expanded views
  (chart, full workflow inspector, Mermaid dialog, expanded code) pin through
  `pinRichViewWithRecovery` (`CodeBlockViewer.tsx`): a block whose pin is
  displaced closes its expanded view and shows a **Reopen** notice; its view
  state is captured at displacement (at most 50 captures) and Reopen restores
  it and pins again, even if the store evicted the entry meanwhile. Pins made
  directly with `pinRichViewKey` bypass this notification.
- `lib/chat/rich-render-cache.ts`: lanes `highlight` (2 concurrent) and
  `diagram` (1); at most 32 queued jobs and 2 MiB queued source (refused with
  `RichRenderCapacityError`, callers show plain source); visible before
  prefetch; in-flight de-duplication with subscriber counting; settled LRU of
  128 entries / 16 MiB with release callbacks; deterministic failures cached
  per input, transient failures not; content-free counters. Queued source is
  counted in UTF-8 bytes. `clearMatching` cancels in-flight work and drops
  settled entries for a deleted scope; `epoch()`/`useRichRenderEpoch()`
  changes on every clear so mounted blocks request cancelled work again.
- `lib/chat/rich-render-priority.ts`: one IntersectionObserver per
  transcript observes the mounted rows and, individually, the mounted rich
  blocks (implicit root, so the scroller clips). `CodeBlock` and
  `MermaidBlock` register their frame (`[data-rich-block]`) through
  `useRichBlockVisibility()` (a callback ref; register on attach, unregister
  on detach, no per-block observers) and pass that block's visibility to
  `useHighlightedLines({ visibility })` / their diagram request, so a long
  row whose first block is on screen requests idle `prefetch` for the
  blocks further down it. A block or row that intersects the viewport
  requests `visible`; overscan and offscreen ones `prefetch`. First answers
  are synchronous geometry checks when the ref attaches, before child
  effects request work; until the observer has answered for a block it
  follows its row, and outside a transcript everything is visible. A queued
  prefetch is promoted (`scheduler.promote`) when its block (or row) scrolls
  in. Block registrations are capped at `MAX_OBSERVED_BLOCKS` (256) per
  transcript; a block over the cap follows its row. Nothing is queued for
  rows that are not mounted.

## Protected content clearing

`lib/chat/rich-content-reset.ts` is the one place that clears protected rich
content. Caches register themselves (`registerProtectedRichCache`) so the
module imports no transport or hook code: artifact reads and search bodies
(`artifact-requests.ts`), publication ledgers (`useArtifactPublications`),
the authenticated identity (`useTranscriptArtifactCapabilities`), search
projections (`markdown-search.ts`), each open find bar's row index
(`useAgentChatFind`) and resolved media
(`media-resolver.ts`, including the image preview cache). The render
scheduler and the view store are cleared directly.

| Trigger | Call |
| --- | --- |
| Gateway token changed (re-authentication, `applyGatewayToken`) | `clearProtectedRichContent("credentials")` |
| Agent-test session lapsed (`handleCredentialLapse`) | `clearProtectedRichContent("logout")` |
| Browser gateway replaced (`installBrowserGatewayApi` with `replaceExisting`) | `clearProtectedRichContent("gateway-replaced")` |
| Desktop connection switched (`App.tsx` connection list) | `noteRichContentConnection(id)` clears on a change |
| Capabilities report a different `backendId` | `noteRichBackendIdentity(id)` clears before exposing it |
| Environment deleted (`environmentStore.removeEnvironment`) | `clearRichEnvironmentContent(id)`: that environment's view state, render entries, artifact reads and ledgers |
| Conversation deleted or revoked (see below) | `revokeArtifactConversation(scope)` → `clearRichConversationContent(scope)` |

Reads in flight across a clear never repopulate a cache (artifact reads
check their in-flight slot, ledger keys carry a clear epoch, capability
reads a generation), and mounted readers re-read under the new epoch. The
renderer has no explicit logout. Closing a tab clears nothing.

Conversation deletion and revocation are decided from authoritative reads
(`artifact-requests.ts`), because the backend answers `not_found` alike for
a missing publication and an out-of-scope one, and its ledger and draft
lists answer an empty list (not `not_found`) for a deleted conversation:

- The backend's `deleteConversation` announces the conversation's
  `transcript-artifact` hint after its commit. `useArtifactPublications`
  re-reads the ledger; publications are immutable and only removed with
  their conversation, so a ledger that showed publications and now reads
  empty (and complete) is a deletion. The same comparison runs on remount
  against the cached ledger, so a deletion missed while unmounted is still
  recognised.
- A ledger read failing with `not_found` or a permission-style failure
  (HTTP 403, or a `forbidden`/`unauthorized`/`permission_denied`/
  `access_denied` code) means the scope itself is gone.
- A publication or representation read failing with `not_found` or a
  permission failure re-reads the ledger (`verifyArtifactConversation`, one
  in flight per conversation): a scope-level failure as above, or an empty
  ledger for a conversation whose content this window had loaded, revokes
  it; a readable non-empty ledger means only that publication is
  unavailable and nothing is cleared. A conversation this window never
  loaded content for is not cleared on an empty ledger.

Revocation clears once: the conversation is marked `revoked` (bounded
content-free map) until a later non-empty ledger read shows it again, so
readers re-requesting after the clear cannot loop. Transient failures
(`storage_unavailable`, transport errors) clear nothing.

Native sessions have no deletion path to hook. The projection's `missing`
status is reported before a session is ensured or adopted and after a
backend restart, and the `native-agent-session` change with `deleted: true`
(`invalidateNativeAgentSession`) retires a provider mapping on tab teardown,
coordinator conversation close or session replacement; in each case the
conversation's artifacts stay owned by its logical key and reopening it
recovers them, so neither clears anything.

## Publication placement

The backend publication ledger is authoritative. Placement happens in two
places that share one rule set and de-duplicate by publication id: the
backend read path of each transcript (the native projection, and the
workflow transcripts below), and the renderer's merge, which fills in what
the rows it holds do not carry. The same two halves serve the native agent
tab, Multi Review reviewer tabs, build-pipeline stage transcripts and
feature-planning chats.

**Backend projection** (`native-agent/service-projection-artifacts.ts`).
Every projection read asks the ledger for the conversation's revision
(conversation key = the session's `logicalSessionKey`, owner environment =
the session's environment; publications of any other conversation or
environment are refused even if a ledger returned them) and re-reads its
publications only when that revision moved or a post-commit hint arrived
(the newest 2,000 of at most 10 pages of 1,000, kept for 64 conversations).
It appends a `type: "artifact"` part (`TranscriptArtifactPartWire`,
`sourcePartId: "artifact:<publicationId>"`, `content` from
`artifactPartContent`) to the end of the row holding the publishing call,
after the per-row projection cache: cached rows are never modified, and an
overlaid row is memoized only under the ledger read that produced it.
Placement is decided per read over the rows that read holds. It never
inserts a row, so provider-positioned windows and history indexes do not
move; a publication with no matching call among the rows read is left to
the renderer.

- The progressive transcript token mixes in the ledger revision, and a read
  whose ledger moved since the previous view does not offer the provider its
  source token, so a provider "unchanged" cannot hide a new publication. A
  row inside the window changes in place; a row outside it that the previous
  view or the per-row cache still holds is sent in `revisedMessages` (and
  kept there while it stays outside the window), within
  `NATIVE_AGENT_REVISED_MESSAGES_MAX` and the revised-rows byte bound
  together with the provider's own revised rows. A part-trimmed head row is
  never sent this way.
- Direct history pages are cached as provider rows and overlaid on the way
  out, so a ledger change never leaves a stale cached page.
- The whole-transcript projection and its detail-recovery tail (`getProjection`, read by
  Control MCP, web annotations and the agent information panel) are
  overlaid the same way. The public API's `session transcript` reads the
  progressive view and direct pages, so the CLI sees the parts too.
- Each committed publication announces `native-agent-session` for its
  environment so open views re-read.

**Native agent tab merge.** The tab still reads the ledger per conversation
(`useArtifactPublications`: on mount, on transport generation change, when a
`transcript-artifact` resource event names the conversation key, on a full
resource resync, and with bounded backoff while a publish call in the loaded
transcript is neither in the ledger nor already carrying its part) and
merges it into the loaded messages (`lib/chat/artifact-publication-merge.ts`).
The resource event is only a hint to re-read; a missed event is recovered by
the next authoritative read.

The ledger is paged forward 200 at a time up to 50 pages (10,000
publications) and the newest 2,000 are kept. Nothing is dropped silently:
when older publications were left out, or the read stopped at its page
bound, the merge adds an explicit system notice row
(`orkestrator-artifact-notice:omitted`, "N older artifacts not loaded …").

- **Already placed**: any artifact part present in a loaded row — at the
  top level or inside a tool, agent or task group, typically the backend's —
  counts as placed and is never added again.
- **Anchored by the backend**: a publication whose ledger entry carries
  `anchor.toolCallId` is appended to the row holding the tool part with that
  `toolUseId` (including tool parts inside a tool group). This wins over
  argument matching; when that call is not loaded, argument matching is
  tried.
- **Anchored by arguments**: a successful `publish_artifact` call whose
  arguments name the artifact and revision gets the artifact part appended
  to the end of its own row. Matching uses arguments and the ledger, never
  tool output, so trimmed, flattened or text-only tool results still show
  the artifact.
- **Unanchored**: a backend-attributed row
  `orkestrator-artifact:<publicationId>` placed by publication time, only when
  that time is inside the loaded range; older ones appear when their history
  page loads. Unanchored rows keep `conversationSequence` order among
  themselves even when their clocks disagree. The native tab and the
  workflow surfaces below create these the same way.

Each publication appears once; a newer revision never retargets an older
row. Text, JSON or tool output that resembles a reference never becomes an
artifact part.

Both placements need the publishing call in the reloaded transcript. Codex
code mode runs the call inside an `exec` cell; a history reload renders the
rollout's recorded `McpToolCall` item through the live normalization, so the
reloaded call part equals the live one. A cell with no record falls back to
a bounded strict-JSON parse of `tools.mcp__<server>__<tool>({...})`
(`bridges/codex-bridge/src/history/code-mode-mcp-calls.ts`), which never
reports success and so never anchors on its own.

Limits: a publication whose row neither the previous view nor the per-row
cache holds (deep history the backend has not re-read) reaches an open tab
through its own merge and other readers when they next page that row.

### Workflow transcripts

Multi Review reviewer tabs, build-pipeline stage transcripts and
feature-planning chats read their providers (or their stored copies)
directly rather than through the native projection. Each one is its own
conversation: the workflow session's own durable key in the workflow's
environment, never anything a model supplied.

| Surface | Conversation key | Environment |
| --- | --- | --- |
| Multi Review reviewer | the reviewer's `sessionKey` (`multi-review:<workflow>:reviewer:<id>`, rotated on restart) | the workflow's |
| Build-pipeline stage, fan-out reviewer, consolidation | the stage session's `sessionKey` | the pipeline's |
| Feature planning | `featurePlanningConversationKey(featureId)`; a story's refinement chat adds `:story:<storyId>` | the plan's `codexEnvironmentId` |

**Publishing.** These agents have no tab credential, so every dispatched
turn goes through the same per-turn bookkeeping as a native turn
(`workflows/artifact-turns.ts`, sharing `artifactDispatch` with the native
service): the turn is noted for attribution and a grant bound to the
conversation, turn and provider session is minted, then revoked when the
turn settles (the reviewer's status read shows the turn ended, the stage
goes idle, the planning reply is read, the exchange fails or is cancelled)
or when its send is refused. No grant is minted while artifact publication
is rolled back. The grant reaches the agent the way its provider can carry
it:

- **OpenCode** keeps its environment-wide `orkestrator` registration beside
  the workflow-result broker, so the grant is the prompt's trusted system
  instruction (`artifactGrant`), as for a native OpenCode turn.
- **HTTP bridges** (Claude, Codex, Cursor, Grok, Pi) replace `orkestrator`
  with the attempt's restricted workflow-result server in tool mode. The
  grant is added to that connection as `agentMcp.artifacts`, and the bridge
  adds a second, artifact-only MCP server, `orkestrator-artifacts`, at
  `/artifact-mcp` on the agent tool server. Its bearer token is the grant
  itself; the agent tool server lists only the seven artifact tools there
  and authorizes every call with that grant, whatever `scopeCapability` the
  model passes. A grant is refused on `/mcp` and every other credential is
  refused on `/artifact-mcp`, so the workflow-result credential still
  carries no artifact authority (`owner.ts` keeps refusing it) and the grant
  none of the result tools. Each bridge reserves the server name, allows its
  tools under every approval policy and in read-only turns (they write only
  to Orkestrator's artifact store), and reattaches when a new turn's grant
  arrives. `orkestratorToolName` treats `orkestrator-artifacts` as an
  Orkestrator server, so its publish calls anchor like any other.

**Placement.** The backend overlays the ledger at each surface's read path
with the native helper (`WorkflowTranscriptArtifacts` over
`ArtifactOverlayIndex`/`overlayArtifactParts`): the reviewer transcript
read, its revised rows and history pages, and every `get_build_pipeline`
message patch. Rows are never inserted, so patch indexes and cursors do not
move. A reviewer's conditional-read token is bound to the conversation's
ledger revision, so a provider "unchanged" cannot hide a new publication.
Feature-planning messages are plain text with no tool calls, so nothing
anchors there; their publications are placed by the renderer as unanchored
rows by publication time, between the request and the reply of the turn
that published them.

**Rendering.** Each surface wraps its rows in a `RichTranscriptScopeContext`
(`useWorkflowTranscriptArtifacts`: `backendId` from the capabilities read,
the conversation above, the provider session as the generation) and merges
the ledger through `useArtifactPublications` and
`mergeArtifactPublications`, so cards resolve in their own conversation,
open views re-read on the conversation's `transcript-artifact` hint, on a
full resync and while a publish call is unresolved, and search, copy, Run
interactive and protected-content clearing behave as in the native tab. A
view that does not know its conversation yet reads nothing.

Limits: an HTTP-bridge workflow turn without a tool-mode connection (a
rollout that disables tool mode for that provider and result kind, or a
stage with no result tool such as PR creation) gets no grant; its
environment-wide `orkestrator` server lists the artifact tools but refuses
them without one. Build-pipeline rows the client already holds are not
re-sent when the ledger moves; the renderer's merge places those.

## Markdown pipeline

`MessageMarkdown` keeps react-markdown and its 32,000-character block /
8,000-character inline caps; the inline renderer still emits phrasing only
and no interactive links. `TextPart` passes a stable `richPartId`
(`sourcePartId` or the part key) to enable the rich path
(`lib/chat/rich-markdown/`):

- `remark-rich-markdown.ts` attaches source offsets, exact fence bodies,
  language and display-only `title`/`file`/`filename` hints, closed/open
  state (a fence clipped by the parser cap is never closed) and block ids of
  the form `kind:offset`, so repeated identical blocks stay distinct and
  appended text never changes earlier ids.
- `disclosure-syntax.ts` is a micromark extension for own-line
  `<details>` / one `<summary>` / balanced `</details>` (nesting at most 4,
  no attributes, never inside code). Recognition is transactional: an
  incomplete, malformed or over-depth candidate is emitted as literal text
  and parsing continues. Bodies are parsed in the same document, so link
  references cross the boundary. No global `rehype-raw`.
- GFM alert blockquotes (`[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`,
  `[!CAUTION]`) become `RichCallout`; unknown markers stay quotes.
- Fence routing: closed `mermaid` → `MermaidBlock`; closed `chart` →
  `ChartFenceBlock` (strict `ChartSpecV1`, no publication affordance);
  `orkestrator-test-list` → `TestListBlock` ([below](#test-list-blocks)); `json`
  keeps the existing JSON treatment; `html`, `svg` and JavaScript stay inert
  source. Open fences show source with a generating state.
- `streaming-text.ts` coalesces display updates to at most one frame and
  20 per second per part with an immediate final flush; provider events and
  backend buffering are untouched.
- Omitted characters show a notice with Copy/Open full source.
- `orkestrator-environment:` links open an environment in the window
  ([environment-links.md](environment-links.md)); every other link keeps its
  existing handling.

## Block components

- **Inline code file references**: inline code such as `src/app.ts:12`,
  `src/app.ts:12:4`, `C:\repo\a.ts:3`, `/abs/a%20b.ts:5` or `src/a.ts#L10`
  becomes a link through the same environment-aware `MarkdownLink` /
  `createFileTab` path as prose file links
  (`lib/chat/inline-file-reference.ts` over `parseLocalFileLinkTarget`). It
  requires a directory part, a file-like last segment and a line number;
  bare names, identifiers, URLs and fenced code are never linked. The text
  stays inside `<code>`, so find and copy are unchanged.
- **CodeBlock**: Shiki 4.5 (`shiki/core`, Oniguruma WASM) in a dedicated Web
  Worker (`lib/chat/highlighter/`), languages compiled on first use, React
  token spans, plain source shown immediately and on any failure (with
  retry). Highlighting stops at 32 KiB or 2,000 lines; 24 visual lines shown
  before Expand. Collapsed and expanded views render the same bounded region
  of at most 400 source lines (`INLINE_CODE_LINE_LIMIT`); expanding only
  lifts the height clip. Fences above the highlight limit render that region
  as one plain text node, never one element per line. Lines beyond 400 live
  in one hidden find mirror; the expanded view says how many lines are
  omitted and offers "Open all N lines in viewer". Copy code copies the exact fence body; Copy as Markdown uses
  a fence longer than any backtick run. "Open in viewer" uses a read-only
  dialog; file hints never write files. Run in terminal is offered only for a
  complete, single-line, non-streaming shell fence without control or bidi
  characters, and opens a new plain terminal through the existing terminal
  capability after the click. The renderer builds its workers as ES modules
  (`worker: { format: "es" }` in `apps/web/vite.config.ts`, network-bytes
  ticket 2023), so each grammar, each theme and the Oniguruma engine is a
  chunk the worker fetches on first use; the worker entry itself is about
  32 KB brotli. The packaged renderer, loaded from `file://` under
  `resources/web`, runs it under its `<meta>` policy (`worker-src 'self'
  blob:`); worker scripts carry no policy of their own.
- **MermaidBlock**: rendered by Mermaid 13 in the backend's supervised worker
  process, without a browser (`transcript_artifact_render_mermaid`, strict
  security, no HTML labels, sanitized, limits re-checked), sanitized again in the renderer (`svg-sanitize.ts`,
  dedicated DOMPurify SVG profile with tokenized CSS checks) before insertion.
  Source/preview toggle, pan/zoom/fit/reset, SVG and PNG export. Syntax
  errors are cached per source and never retried automatically; an earlier
  preview is labelled while a new one renders. Without the preview worker
  the source is shown with an explanation. Math labels are not rendered
  (HTML labels are off, Mermaid's math plugin is not bundled); the backend refuses `$$…$$`
  sources with diagnostic `math_labels_unsupported` and they fall back to
  source. The expanded dialog's
  open state is kept in the scoped view store, so it survives scrolling
  away and back.
- **RichTable**: semantic headers and alignment, local horizontal scrolling,
  wrap and expand, Copy as Markdown / CSV, Download CSV (UTF-8 BOM) and a
  separately labelled spreadsheet-safe CSV. A header button sorts the view:
  ascending, descending, then back to source order, with `aria-sort`. A column
  whose filled cells are all numbers (`%`, currency, thousands separators,
  K/M/B, a leading `±` or `~`) sorts by value, anything else as text; blank,
  `–` and `n/a` cells stay last. Number columns without an authored alignment
  are set right. The choice lives in the rich view store. Copies and downloads
  always keep source order, so they stay the table the agent wrote. A table
  that is still streaming or was cut off cannot be sorted. Find counts matches
  in source order, so `find-reveal.ts` reads a sorted body back in that order
  before pairing matches with rows; a match that spans two rows of a sorted
  table is counted but not highlighted. Sorting while Find is open moves rows
  without changing the text, so the table announces it
  (`SEARCH_TEXT_MOVED_EVENT`) and the list draws the highlights again.
- **Media**: a shared environment-scoped resolver (existing detail refs and
  file reads, the image preview cache), a gallery dialog with keyboard
  navigation, zoom, pan, fit, original size, Copy image and Download
  original, and MIME-aware previews (audio/video with native controls and
  metadata preload, SVG files as images only, HTML attachments as source,
  others as metadata and download). PDFs show a static first-page image and
  the page count rendered by the backend's isolated preview worker
  (`transcript_media_pdf_preview`, see
  [PDF attachment previews](transcript-artifacts-runtime.md#pdf-attachment-previews)),
  or metadata only over 100 pages / 20 MiB, without a worker, or for
  inline-only bytes; Download original always remains.
  Markdown images can declare placeholder dimensions in the optional title,
  for example `![Diagram](diagram.png "size=640x360")`. The placeholder uses
  declared or previously observed dimensions when available and a bounded
  4:3 box otherwise. Once bytes arrive, the viewer uses the image header
  dimensions (PNG/GIF/JPEG) as `width`/`height`. States are distinct
  (pending, blocked, denied, unavailable with Retry, too large, unsupported
  or over the 40-megapixel decode ceiling, decode failed) and failures keep
  the alt text and permitted actions. File-preview video and audio read no
  bytes until **Load video** / **Load audio**. Activation requests a
  short-lived capability with `transcript_media_open_stream`. Audio needs a
  reachable content origin. Video can also stream through the command gateway
  (see [Video across nodes](transcript-artifacts-runtime.md#video-across-nodes)).
  The player uses native controls, `preload="metadata"`, no autoplay and single
  byte ranges. Streamed media is bounded by the backend's maxima (2 GiB host,
  512 MiB container; `STREAMED_MEDIA_MAX_BYTES`), not the 8 MiB inline
  bound. Destroying the viewer pauses the element and closes the capability
  (`transcript_media_close_stream`); nothing else is cancelled. Only files
  the resolver itself would read from a live path stream
  (`mediaStreamTarget`: an absolute host path, or a safe workspace-relative
  container path; never inline, remote or detail-reference bytes). A
  detached transcript streams a host path with no environment, under the
  `read_file_base64` roots; its container paths keep the base64 read. The
  bounded base64 path stays the fallback: no reachable content origin, an
  older backend, a transient staging limit (`renderer_unavailable`,
  `capacity_exceeded`, `invalid_input` from a backend that predates
  environment-less streams, unknown command), or a stream that errors before its
  metadata loads (a desktop window attached to a remote backend). Refusals
  (`policy_denied`, `not_found`, `package_size_exceeded`,
  `unsupported_kind`) are shown as denied, unavailable, too large or
  unsupported and never retried through base64. Playback that stops after
  metadata (expiry, revocation) offers **Load again**. On the base64 path,
  assets above `INLINE_MEDIA_PLAYBACK_MAX_BYTES` (8 MiB, the existing
  per-attachment limit; `lib/chat/media-presentation.ts`) offer Download
  original instead of playback. A streamed asset within 8 MiB keeps
  Download original, read only when clicked. Markdown images
  (`MediaBlock.tsx`) are images only and do not stream. Attachment
  thumbnails in `NativeMessage.file-parts.tsx` do not yet use these states.
- **Image versions**: a transcript image keeps the version its message
  first showed, so an agent overwriting `1-top.png` does not change earlier
  messages. Inside a message (rich scope plus message identity), the
  resolver reads a local image through `transcript_media_pin`
  (`commands/registry-transcript-media.ts`, protocol
  `transcript-media-pins.ts`) instead of `read_file_base64` /
  `read_container_file_base64`. The backend invokes those same registered
  readers on first use. A local build stage also has a narrow fallback
  for tool reads of temporary images (see below). The backend saves the
  bytes as a pin keyed by environment, conversation, source
  message and reference (`native-agent/transcript-media-pins.ts`), and returns the saved
  copy from then on without touching the file. A provider-reported image
  behind a detail reference (a Read or view tool, an image part with a
  provider path) is pinned the same way inside `getProjectionToolDetails`,
  keyed by its per-message detail reference, and reports provenance as
  `NativeAgentToolDetails.fileSnapshot`. Pins live under
  `<dataDir>/transcript-media-pins/<environment digest>/` (`blobs/<sha256>`,
  stored once per environment, and `pins/<digest>.json`). They are bounded
  per environment at 512 MiB and 20,000 pins, and are deleted with the
  environment. Over the byte bound a pin is recorded without bytes and
  answers `status: "live"`.
  Raster image cards request `thumbnail: true` on the pin or deferred detail
  read. The owning backend keeps the original and returns a first-frame WebP
  scaled to fit 576 × 768 without enlargement. Thumbnail and original reads
  have separate in-flight requests and cache keys. Opening the gallery or
  navigating to an image fetches just that original, even while its thumbnail
  is pending. Inline data, public URLs, browser-only formats and Markdown
  images keep their existing paths, as does a deferred image whose data URL
  type or bytes are not a raster the resizer reads (an extensionless SVG, for
  example): the backend returns its unmarked original. An older backend may
  also return an unmarked original, which the viewer can reuse.
  The resizer allows two decodes at once and bounds its waiters (32) and
  retained input (64 MiB). A failed thumbnail reports one of four kinds
  (`IMAGE_THUMBNAIL_FAILURES`): `busy` (the queue is full: the renderer backs
  off and asks again, then leaves the tile retryable by a click or remount
  rather than marking it unavailable), `tooLarge` (shown as "too large to
  preview" on the tile and in the viewer, which then does not transfer the
  original), `unavailable` (the decoder refused a sniffed raster: the
  renderer reads the original instead, which the browser may still decode)
  and `unsupported` (not a raster: fails closed).
  A tile's bytes, provenance and failure belong to its node and media key,
  so a reused part that now names other bytes never shows or opens the old
  ones. A tile that fails while its viewer is open is not dropped until the
  viewer closes, and adopts the original if the viewer loaded one. When a
  tile showed a saved pin but its original comes from elsewhere (a lost
  saved copy, or a direct read after a failed pin), the viewer says so and
  offers "Download current file" instead of "Download original".
  The image-preview cache holds only bytes that cannot change: inline and
  remote bytes, and saved pins under a message-scoped key. A live file read
  (no message to pin to, a backend that predates pins, or a pin answering
  `live`) is never cached, so it is read again on the next mount instead of
  showing an earlier copy. An original read can fall back to a direct read.
  Coordinator conversations have no environment row. For a coordinator
  runtime id, `transcript_media_pin` serves only images staged in that
  coordinator's attachment directory (that conversation's, when the id names
  one; symlinks are resolved first), read through `read_file_base64`. It
  stores no pin: each staged file is written once, under a fresh random name or
  one made from its content, and never rewritten, so it already is the saved
  copy. The answer is `pinned`, resized for a tile, and cached like any pin, so
  a sent image's tile costs one small read and a remount none. A picture the
  coordinator itself shows is such a file: `show_images` copies it there first
  ([Showing pictures](coordinator.md#showing-pictures)), so it stays when its
  source changes or its environment is deleted. Any other coordinator path,
  and any container reference, is refused.
  A failed thumbnail pin falls back to a direct read only for a detached bug
  report, a backend without the pin command, or a coordinator conversation
  whose pin was refused for a reason other than a resize failure (another
  host path, or a backend that predates coordinator pins), to avoid
  downloading a full file on a resize error.
  Pins are made on first display, not when the agent wrote the file. A
  workspace image first shown after its file was overwritten therefore holds the
  newer bytes. When the file's modification time (known for host files) is
  later than the row's clock, the image is labelled **Changed since**; a
  live copy is labelled **Current file** (`lib/chat/media-snapshot.ts`).
- **Temporary pipeline images**: agents are instructed to keep even intermediate
  screenshots in the workspace, under `.orkestrator/previews/` or the project's
  Git-ignored preview folder, with a fresh name each time. A pipeline stage
  reads stored messages without the native tab's tool detail references. For
  a viewed image under `/tmp/`, the renderer adds a `pipelineImage` hint: the
  stored row's id and index and the image part's index in that row, all from
  before display splitting, and sends the provider's literal file name rather
  than the parsed `file://` URL (a `#`, `?` or `%` in the name would not
  survive parsing). The hint is only a lookup aid. The pin is first tried
  under the display message's ordinary workspace identity, so a worktree
  hosted under `/tmp` keeps the pins its messages already hold. Only when the
  normal reader refuses the path as outside its roots does
  `commands/pipeline-image-read.ts` check that one committed row in the same
  local environment and stage. The addressed assistant image part must report
  the exact file name and URL as viewed, and its own clock bounds the file's
  change time, so two views of one rewritten scratch file each show their
  own version.
  The bounded host reader rejects symbolic links. The opened file must have
  one link, belong to the backend user, have a change time between stage
  start and the recorded view, and match a supported raster signature.
  This keeps a reused scratch name from silently substituting a newer file.
  That pin has its own key (stored row and part), which neither a Markdown
  reference nor another view of the same path can reuse. Markdown, container
  reads and general file commands
  gain no access to the host temporary directory. If the file disappeared
  before first display, the preview stays unavailable.
- **Static HTML documents**: a published `html-static` card displays its
  verified effective HTML. See [Static document presentation](#static-document-presentation).
- **Diffs**: edit and shell rows render backend-prepared change projections
  and hunks (raw-lines-v1 counts and bodies from one measurement); the client
  never counts or diffs. Bodies beyond their budget say so and keep exact
  counts. See [change-tracking.md](change-tracking.md).

### Test list blocks

An Address Findings reply, or a graph review's preparation, ends with the tests
to run next in a fenced `orkestrator-test-list` block
([test-step.md](test-step.md#when-it-runs)). `TestListBlock` shows it as one line,
closed by default. The info string alone chooses it, matched exactly as the
backend does; the same JSON in a `json` fence, or under the name in capitals,
stays a code block.

| Block | Line |
| --- | --- |
| Read | "Test list handed over: 5 tests, 4 checks". Opens into the tests with their reasons, the checks, the full suite when the list asks for it, and what is not covered. |
| No tests | "Test list handed over: no tests needed, 4 checks", with the reason. |
| Still arriving | "Writing the test list…", which does not open. |
| Not valid, or cut off | "The test list could not be read". Opens to the original text. |

- The content is untrusted: plain text, no links and nothing to run.
  `parseSubmittedTestList` bounds the entries of a list that reads.
- A list that the message's 32,000-character cap cuts is read, searched and
  copied from the message in full, as the backend reads it. One that cannot be
  read shows only its text within the cap.
- Text alone cannot tell a paused reply from one that ended early, so
  `NativeChatShell` names the row its running turn is writing
  (`WritingMessageContext`). A part may carry its source message's id, so the
  comparison uses `RichMessageIdentity.rowId`. Other lists fall back to the
  `live` hint.
- `lib/chat/test-list-view.ts` holds the entries that both the block and the find
  projection use, so they cannot differ. A closed list keeps its text in a
  hidden mirror that find opens.
- Plain-text excerpts of a reply (a coordinator's status notice, the prompt
  navigator's preview, message search in the command palette) replace the block
  with `replaceTestListBlocks`. They say "[Test list handed over]" only for a list
  that reads, "[Test list could not be read]" for one that does not, and
  "[Test list]" when the text ends inside the block. Message search shows the
  entries instead, and reads no further than its own limit for a message.
- A graph run's artifact card shows the same line, and takes the closing fence
  from the artifact in full.

## Find, copy and accessibility

Find pairs model matches with DOM text per rich block
(`lib/chat/rich-markdown/search-segments.ts`). `markdownSearchProjection`
returns the searchable text plus one segment per outermost keyed block —
code, diagram, disclosure (a test list counts as one), table — with its stable block id, its range in
the projected text, its range in the part's source and its reveal action
(`open-disclosure`, `show-source`). `getNativeMessageSearchText` carries
`getNativeMessageSearchProjection` (`withSearchProjection`), which numbers
segments by source part. `VirtualizedMessageList` groups DOM ranges by the
outermost `data-rich-block-key` around them (decoded to source part and
block id) and pairs the n-th match of a block with the n-th range inside
that block's element; prose pairs by ordinal among prose ranges only, so a
disagreement inside one block cannot shift any other match. Repeated block
ids in several parts of one message pair by part order. A chart fence is
not keyed (its labels are a mirror beside the chart) and counts as prose.
Reveal acts on the block that holds the active match. **Offset
convention:** every offset is UTF-16 code units (JavaScript string
indices) with no normalization — projected-text offsets, source offsets and
`findAgentChatTextMatches` alike.

`native-message-search.ts` indexes text parts from the renderer's own parse
(`markdown-search.ts`), including hidden disclosure bodies, diagram source
and chart labels, and artifact cards by their search roots: the summary,
then — once the card has loaded and is showing it, or for a static document
once Find has read its stored text — the body
(`artifactPartSearchSegments` in `lib/chat/rich-search-text.ts`). A chart
artifact's body root holds its labels (`chartSpecSearchText`), a workflow
snapshot's its title, description, node and edge labels, a static document's
the text its frame reported or the text stored when it was verified ([Static
document presentation](#static-document-presentation)), all as hidden mirrors bounded to
64 Ki characters; a Mermaid artifact's source is a search root only while its
source view is shown. The card writes that text to a synchronous cache keyed by
publication id and bounded by count and total characters
(`rememberArtifactSearchBody` / `cachedArtifactSearchBody` in
`artifact-requests.ts`), so an unloaded body contributes only the summary.
Each entry names its conversation, so clearing a conversation's or
environment's protected content takes its text too. A match in a chart's,
workflow's or unframed document's mirror leads to its card; a framed static
document highlights it inside the frame ([Static document
presentation](#static-document-presentation)). While its bar is open,
`useAgentChatFind` follows the cache (`artifactSearchBodyRevision`), so a body
arriving or leaving updates the count with no query edit, in the same commit
that changes the card's mirror, and counts and DOM pairing agree. A card that
mounts again with the same body changes nothing, and a closed bar does not
subscribe. The selection is held by identity
(`agent-chat-find-selection.ts`): its row, its source in the row
(`SearchProjection.roots`, a text part or an artifact's summary or body, named
by its place in `message.parts`) and its offset in that source. Text arriving
before it moves its position and its number in the count, not which match it is,
and recomputing around the same selection is not a navigation, so a reader who
scrolled away stays there. A selection whose text has gone falls to whatever now
holds its place, which is a navigation. Toolbar
chrome (`data-rich-chrome`) is excluded from find highlighting and copy.
Find temporarily reveals a hidden match and restores the user's choice when
find closes. Copy code, Copy source, Copy table, Copy data and Copy message
are separate actions; Copy message includes each artifact's one-line text
summary. Toolbar buttons have accessible names and pressed states; dialogs
trap focus, close on Escape and restore focus. Radix returns focus only to a
`DialogTrigger`, so dialogs opened from a toolbar button spread
`useDialogFocusReturn()` (`lib/dialog-focus.ts`) onto
their `DialogContent` (the source viewer and the expanded table do; the
expanded Mermaid dialog does not yet).

## Transcript virtualization

`VirtualizedMessageList` keeps Virtuoso and its stable header/footer
components; rows are keyed by message id and carry `data-chat-message-key`.

- **Scroll ownership.** One `TranscriptScrollController` per viewport owns
  every scroll write; see [transcript-scroll.md](transcript-scroll.md) for
  follow intent, cancellation, measured convergence, semantic anchors,
  activation, tool-group viewports and streaming Markdown reuse.
- **Follow pausing.** Auto-follow pauses while the reader has a
  non-collapsed selection inside a transcript row, while find is open, and
  while a live interactive artifact is in the panel or full screen or an
  expanded viewer is pinned. `setFollowPaused(reason, paused)` holds one
  reason; taking one retires an incompatible navigation, and Virtuoso
  receives a literal `false` follow prop while any is held. Growth pinning is
  suppressed but owed; releasing the last reason brings a reader who still
  wants the tail to it, unless a navigation or their own movement superseded
  the pause. Lists whose scroll props lack the setter pause locally.
- **Keep-mounted.** The row holding the selection (or, failing that, the
  focused element) is protected: Virtuoso's `minOverscanItemCount` is raised
  just enough toward it — `KEEP_MOUNTED_MARGIN_ROWS` (2) beyond the visible
  range on each side plus the distance to the row — up to
  `KEEP_MOUNTED_MAX_ROWS` (8) rows away. Beyond that, or when the selection
  collapses or focus leaves the row, protection is released and the row
  unmounts like any other; its DOM selection does not survive, its view
  state does. Only one row is protected; because Virtuoso renders a
  contiguous range, rows between it and the viewport are rendered too, which
  the row bound limits. The visible range is held in state only while a row
  is protected, so ordinary scrolling does not re-render the list.
- **Long-transcript fixture.**
  `components/chat/rich-transcript.long-fixture.test.tsx` renders two
  3,000-message transcripts whose environment, session and message ids
  collide (different backends), with 100 rich blocks in clusters (code,
  diagrams sharing five sources, disclosures with nested code, tables, a
  malformed chart), a windowed Virtuoso stand-in and fake renderers that
  record counts only. Over 20 scroll/expand cycles it checks lane
  concurrency (2/1), queue count and bytes, a settled cache that fills to
  its 128-entry bound once and stays there, bounded view state, that settled
  rows do not re-render on unrelated updates, that stale highlight replies
  never replace current content, and that observers, object URLs, mounts
  and pins are released when the transcript closes.

## Performance gate

A real-browser gate compares this renderer with the pre-change commit
`67a6cc31` on the same seeded fixture. It is not part of any test suite; run
it explicitly:

```bash
# This checkout only (numbers, convergence; exit 1 if convergence fails)
mise exec -- bun e2e/perf/rich-transcripts-perf.ts

# Against a baseline checkout (exit 1 on a >10% regression or non-convergence)
git worktree add --detach /tmp/rt-base 67a6cc31   # outside this checkout
#   link node_modules from this checkout (the baseline imports none of the new
#   packages), keeping @orkestrator/* pointed at the baseline's own packages,
#   then copy e2e/fixture/{main.tsx,RichTranscriptPerfFixture.tsx} into it
mise exec -- bun e2e/perf/rich-transcripts-perf.ts \
  --root change=. --root baseline=/tmp/rt-base --runs 5 --cycles 20
git worktree remove --force /tmp/rt-base
```

Options: `--runs N` (default 3, interleaved and order-alternated per run),
`--cycles N` (20), `--keystrokes N` (240), `--cpu-throttle N` (CDP CPU
throttling), `--no-stream` (diagnostic: no streaming response),
`--cpu-profile` and `--no-minify` (CDP CPU profiles with readable names), and
`--bundled-chromium` (Playwright's Chromium, for a host without Google Chrome;
compare only runs of one browser), `--typing-at-message N` (type with message N
on screen, such as a static document at index 25 + 150k, rather than the tail) and
`--retained-mib N` (pads the same 3,000 messages to about N MiB of encoded
JSON through `?retainedMiB=N`, so a large retained history stays under the
4,096-message client cap; the 2026-10-24 run at 8 MiB is in
to-do 0050, retired 2026-11-15: `git show a8b89f154:docs/todo/transcripts-and-observation/0050-transcript-history-efficiency.md`).
Every run also covers the page with another tab for 10 s while the response
streams and then brings it back, recording the first frame and long tasks
after. A page Playwright drives stays `visible`, with timers at full rate,
when covered, minimized or frozen, headless or `--headed`, because a DevTools
session is attached to it; the report records the visibility the page saw.
The report (numbers only) is written to
`output/benchmarks/rich-transcripts/<run-id>.json`.

**Hidden documents.** `e2e/perf/hidden-resume-perf.ts` measures a truly
hidden and resumed page instead. It launches installed Google Chrome itself
(fresh profile, default background throttling, as the Electron window keeps),
serves the same fixture through a local proxy that injects a self-timing
probe, and uses only the browser target over CDP to minimize and restore the
window, so no DevTools session is attached to the page:

```bash
mise exec -- bun e2e/perf/hidden-resume-perf.ts \
  [--runs 3] [--retained-mib 8] [--hidden-seconds 10,60] [--stream timer,network]
```

The `timer` stream is the fixture's own interval, which Chrome throttles while
hidden; `network` ticks it from a server-sent event every 50 ms
(`__richPerf.streamTick`), which a hidden page still receives at full rate, as
it would a real backend's updates. Per run it records the visibility the page
saw, stream ticks while hidden, the time from `visibilitychange` to the next
frame, long tasks and long animation frames in the 3 s after, and the JS heap
before and after, in `output/benchmarks/hidden-resume/<run-id>.json`. A page
that has not reported 180 s after it was restored is recorded as such
(`shownReported: false`), with the `visible` and progress reports it did send.
A Chrome window appears on screen for each run.

**Fixture.** `/rich-transcript-perf`
(`e2e/fixture/RichTranscriptPerfFixture.tsx`) mounts the real
`NativeChatShell` (Virtuoso `VirtualizedMessageList` + `NativeMessage`) with
the real `NativeComposeBar`, whose text state lives beside the shell as in the
agent tab controller, over a seeded synthetic transcript of 3,000 messages:
100 rich blocks (TypeScript, Python, Rust, Bash, JSON and Go fences, Mermaid
fences over five sources, `chart` fences, tables, `<details>` with nested
code, callouts, inline data-URL images), 50 deferred image parts resolved
through `loadToolDetails`, about 67 JSON payloads (tool output and bare JSON
messages), 20 published chart/Mermaid artifact parts and 20 published static HTML
documents (each with a timeline per row). A fake
`window.orkestrator.invoke` answers capabilities, publications,
representations and Mermaid renders instantly. Highlighting uses the real
Shiki worker. The page builds unchanged against the baseline: modules that
exist only after the change are feature-detected with `import.meta.glob`.
Probes are content-free: row/rich-block/`pre` mount counts (a
`MutationObserver`), highlighter invocations (a wrapper around the worker
backend), constructed/terminated workers, backend call counts, and
`richRenderScheduler.stats()`/`counters`, `artifactRequestCacheStats()` and
`richViewStoreStats()`.

**Method.** Each run builds the fixture with Vite (production React), serves
it with `vite preview`, and uses a fresh headless installed Google Chrome
(`channel: "chrome"`, 1280×900). While a response streams TypeScript into a
code fence (12 characters every 50 ms), it measures:

- **Composer latency:** 240 keystrokes into the real composer, 35 ms apart.
  The latency of each keystroke runs from the `keydown` timestamp to a
  message-channel turn after the next `requestAnimationFrame`. Also recorded:
  Event Timing entries over 50 ms, long tasks, long animation frames and CDP
  main-thread time.
- **Scroll frame time:** 300 wheel events of 300 px up through history,
  recording `requestAnimationFrame` intervals, frames over 33 ms, long tasks,
  long animation frames, queued scheduler work (sampled every 100 ms), mounts
  and highlighter calls.
- **Convergence:** 20 cycles over five fixed history regions. Each cycle jumps
  there, expands up to three collapsed disclosures, wheel-scrolls, and closes
  and reopens the conversation. After a forced GC it samples settled cache
  entries and bytes, queued work, artifact request cache, view state, live
  workers, DOM nodes and JS heap. A sweep then visits all 184 messages that
  hold rich content. The run converges when the settled cache, queue and view
  state stay within `FRONTEND_RENDER_POLICY`, there is at most one worker, and
  revisits after the first rotation do not grow retained state.

**Results (2026-10-20).** Google Chrome 155.0.8059.85, headless; Mac mini
(Mac17,16), Apple M5 Pro (6 Super + 12 Performance cores), 64 GB; macOS 27.0
(26A425); Bun 1.4.3, Playwright 1.64.0, Vite production builds. Five runs per
target, interleaved. The gate compares the median of the per-run medians/p95s.

| Metric | Baseline `67a6cc31` (5 runs) | Change (5 runs) | Δ | ≤10% |
| --- | --- | --- | --- | --- |
| Composer latency median (ms) | 11.4 (10.8–11.65) | 11.9 (10.45–12.65) | +4.4% | pass |
| Composer latency p95 (ms) | 19.1 (18.6–19.51) | 19.4 (18.0–19.61) | +1.6% | pass |
| Scroll frame interval median (ms) | 16.7 (all runs) | 16.7 (all runs) | 0% | pass |
| Scroll frame interval p95 (ms) | 16.76 (16.7–16.8) | 16.7 (16.7–16.8) | −0.4% | pass |

A confirming 3-run session on the final code also passed: composer median
11.7 → 11.95 ms (+2.1%), p95 19.1 → 19.2 ms (+0.5%), scroll frame median
and p95 16.7 → 16.7 ms (0%).

Supplementary (medians of runs, baseline → change):

- **Long tasks.** No long tasks while typing or scrolling in either build, and
  no Event Timing entries over 50 ms. Frames over 33 ms while scrolling were
  0% → 0–0.2%.
- **Main thread.** Busy time was 14.1% → 15.6% while typing and 15.7% →
  16.3% while scrolling.
- **First row.** 463 → 471 ms after navigation.
- **Mounts.** About 1,080 → 1,150 rows mounted per 90,000 px scroll; the
  change also mounts about 44 rich blocks (the baseline has none).
- **Highlighting.** 5 highlighter calls while scrolling. While streaming, 50
  calls per 201 ticks: highlighting runs on completed lines, and resumed
  grammar state is coalesced.
- **Queued work.** Peak queued work sampled was 0 jobs and peak in-flight work
  was 2. Opening the transcript issued one backend call and highlighted
  nothing, so no offscreen block is parsed up front.

Convergence passed in every run:

- **Settled cache.** Entries settle after the first rotation (≈62 → 64, then
  flat) at about 1.2 MB estimated.
- **Sweep.** The all-rich sweep peaks at 108–113 entries and 1.7–1.8 MB with
  nothing queued, within the 128-entry / 16 MiB bound. The fixture has fewer
  distinct render keys than 128, so LRU eviction itself is exercised only by
  the happy-dom long-transcript test.
- **Other state.** The artifact request cache held 6 entries (9 KB). View
  state stayed at 0 (no view choices were made). There was 1 highlighter
  worker and a constant DOM node count.
- **Heap.** Post-GC heap rose by the same +0.35 MiB over cycles 5–20 in
  both builds (change 16.2 → 16.5 MiB, baseline 14.4 → 14.8 MiB).

**Limitations.**

- **Saturated scroll metric.** The scroll metric is vsync-bound at 60 Hz on
  this machine: both builds hold 16.7 ms frames, so main-thread busy time is
  the more sensitive scroll signal.
- **Noise.** Run-to-run spread of the composer median is up to about 18%,
  comparable to the threshold, which is why five interleaved runs and
  medians of medians decide.
- **CPU throttling.** The earlier streaming composer median regression of
  13–20% is fixed by containing each code line's layout and deferring open-fence
  highlighting until closure, while preserving completed line nodes for
  selection. Review qualification on 2026-10-20 used three interleaved runs per
  checkout at `--cpu-throttle 4`, with twenty cycles each: composer median
  12.70 → 13.00 ms (+2.4%), p95 20.20 → 19.91 ms (−1.4%), and unchanged scroll
  median/p95 (16.70/16.80 ms). All runs converged. See the
  [review-fix evidence](../handoff/2026-10-20-rich-transcript-review-fixes.md#throttled-performance-gate)
  and `output/benchmarks/rich-transcripts/2026-10-20T14-43-04-959Z.json`.
- **Headless and single host.** The gate runs headless on one host; it does
  not cover Electron, a 120 Hz display or lower-end hardware.

## Draft inspection

Tool rows of the canonical authoring tools (`create_artifact`,
`update_artifact`, `preview_artifact`, `get_artifact_operation`, detected
with `orkestratorToolName`) carry an **Inspect draft** action beside the
row's disclosure trigger (`ArtifactDraftInspector.tsx`). Its dialog lists
the conversation's drafts (`transcript_artifact_list_drafts`, owner-scoped
like publications) and, for the selected artifact, shows a "Draft — not
published" label unless that exact revision is published, the exact
revision source in 64 KiB slices through `transcript_artifact_read_draft`
(Load more up to 1 MiB displayed; Copy source reads the whole source up to
2 MiB and refuses if the hash changes between slices), the latest
verification's status, error code, diagnostics with codes and locations,
and up to four failed-preview diagnostic captures as images. It re-reads on
`transcript-artifact` events. Nothing in it previews, publishes or runs a
draft. `ToolPart` accepts an optional `mcpServerName`; the renderer does not
pass it yet, so a bare tool name is judged by its title alone.

## Charts and workflow snapshots

`NativeChart` renders the protocol scene as React SVG: legend toggles (view
only), hover/focus inspection, a semantic data table, Source JSON,
Copy/Download CSV, Download JSON and theme-aware Download SVG. The same
component serves `chart` fences and published chart artifacts. The scene is
laid out at the measured width of the transcript, not scaled, so text keeps
its size on a phone.

Bar charts have three layouts: columns, rows (`orientation: "horizontal"`)
and `layout: "small-multiples"`, one panel of rows per category on a shared
scale, in two columns from 520px and one below that. A series `group` shares
one colour and one legend entry, and toggling the entry hides all its series.
`sort` orders the drawing (and its SVG export) only; the data view, CSV and
JSON keep source order. `low`/`high` on a point draw a whisker and appear in
the tooltip, data view and CSV. In small multiples, selecting a row dims the
other series in every panel until it is selected again or Escape is pressed.
The options are strict: a combination that would draw something misleading is
rejected with the path of the field to change, and the bounds are in
`CHART_POLICY`.

The palette (`CHART_PALETTE`) has eight fixed slots per theme, chosen for
separation under simulated colour blindness and 3:1 contrast;
`chart-svg.test.ts` pins both. A ninth entry repeats a colour with a fill
texture. Textures are otherwise left off on screen, where the legend, row
labels, tooltip and data view carry identity too, and are added for forced
colours, print and exported SVG. Lines always keep their dashes and markers.
A change to what a scene looks like needs a new `CHART_RENDERER_VERSION`.

`WorkflowSnapshotCard` shows the captured snapshot labelled with its capture
time and revision, an omission notice for summary snapshots, a bounded inline
subset (24 nodes) with a full dialog, and a table alternative. **Open live
workflow** opens a separate `WorkflowLiveInspector` that polls and reacts to
resource change events, with connecting, live, stale/offline, terminal and
unavailable states; it never writes into the snapshot. Node links open
existing Multi Review views; other targets are shown as
unavailable.

## Live interactive host scope

An interactive page normally runs in its own transcript row; the live host below
is for the side panel, full screen and clients that cannot frame the content
origin
([Displaying live artifacts](transcript-artifacts-runtime.md#displaying-live-artifacts)).
A page in its row ends with the row, so it needs none of these rules.

The live host disposes its document and releases the backend live session
when its scope stops being valid: the conversation's environment is deleted
(or marked deleting), the user selects another environment that is not also
in the multi-selection, the authenticated backend changes, or the
conversation's session generation changes. The store records the reason
(`ended`), and the transcript card shows its saved preview with "Interactive
view closed: <reason>" and a Dismiss action. Running it again starts a new
session.

In browser mode the document runs inside the trusted viewer shell served on
the content origin (`/s/<capability>`; see
[transcript-artifacts-runtime.md](transcript-artifacts-runtime.md#content-serving)).
When the artifact frame reloads or tries to navigate, the shell removes it
and notifies the host, which ends the channel and shows the saved preview
with Reset.

## Static document presentation

A published `html-static` revision displays its stored effective HTML in the
card (`StaticHtmlArtifactView`, `StaticHtmlFrame`), with the capture kept for
geometry, loading, explicit preview and export, and eligible failures. The
presentation is independent of the preview worker and of `liveInteractive`:
replay needs an authorized read of the stored bytes and this runtime.

**Reading (`lib/chat/static-html-document.ts`).** `readWholeRepresentation`
stops at its limit and can return a partial result, so a settled read proves
nothing. `readVerifiedEffectiveHtml` reads `effective-html` bounded by the
display budget and refuses to show it unless the artifact, revision and
representation match the publication, the encoding is `utf8`, `nextOffsetBytes`
is null, `byteLength` and the actual encoded length both equal `totalBytes`, and
both the response hash and a SHA-256 of the received bytes equal the receipt's
`source.effectiveSha256`. Web Crypto is used where it exists; a plain-HTTP
gateway is not a secure context, so `graphs/sha256` is the fallback rather than a
reason to skip the check. Every page must also name the same artifact, revision,
representation and whole-document hash, and a read must advance. The scope
generation is rechecked after every asynchronous stage. Failures are typed
(`static_identity`, `static_incomplete`, `static_integrity`,
`static_over_budget`) and never cached.

The result is cached under `[static-document, backend, environment, session,
generation, publication, revision, hash, runtime version]` in the artifact read
cache, so the protected content registry already clears it. Theme and width are
presentation state and are not in the key. Stored bytes are never rewritten from
a browser's reserialized DOM.

**Runtime (`packages/protocol/src/static-html-presentation.ts`).** A
self-contained function serialized into an opaque frame (`sandbox="allow-scripts"`,
never `allow-same-origin`). It parses and sanitizes inside the frame, so
artifact HTML is never parsed in the privileged application DOM, and enforces the
byte and element budgets before the document becomes visible. Its click handling
is deliberately narrower than the design runtime's: only `a` and `area` have their
default prevented, so `<summary>` still toggles and text still selects.

Its sanitizer is the design runtime's, shared by reference:
`createStaticHtmlSanitizer` (`packages/protocol/src/static-html-sanitizer.ts`) is
a self-contained factory that each runtime's script serializes beside the runtime
and passes to it as an argument, because a serialized function has no module
scope (`designRuntimeSource`/`designBootstrap` and
`staticHtmlPresentationRuntimeSource`). A document is therefore cleaned by the
same code when it is verified and when it is shown.
`static-html-presentation.test.ts` checks that both scripts embed that one source
and that neither runtime's own body carries the rules, and still compares both
runtimes' output on the reference and hostile documents;
`static-html-sanitizer.test.ts` covers the rules themselves. The static
renderer's identity, `STATIC_RENDERER_HASH` (compared at publication), covers
`installDesignRuntime` and the sanitizer's source, and both reach the preview
worker bundle and so its image's context digest. Any change to the sanitizer,
even a refactor, makes unpublished `html-static` receipts stale (publication refuses them until the draft is previewed
again; published revisions are untouched) and
asks every install with a prepared worker image to prepare it again once. The
change that unified the two copies (to-do 4650 (retired), task 3) paid that
cost once.
`ARTIFACT_VERSIONS.staticSanitizer` (`design-runtime-sanitizer:v1`) names the
rule set in receipts; bump it when the rules' behaviour changes.

The presentation runtime is the other side of that line. Neither
`installStaticHtmlPresentationRuntime` nor anything else in its file reaches the
worker bundle, so changing it moves neither `STATIC_RENDERER_HASH` nor the context
digest: no receipt is re-verified and no image rebuilt
(`preview-worker-context-digest.test.ts` pins the bundle's contents).
`rich-content-policy.ts` is different. The worker imports it, and
`STATIC_PRESENTATION_POLICY` stays in its bundle, so a new value in that table does
change the digest. A limit only the frame reads therefore lives beside the runtime
(`STATIC_HTML_MAX_FIND_QUERY_CHARACTERS`). The worker also bundles
`staticHtmlDocumentText` (`static-html-document-text.ts`), a copy of the frame's
text walk that reads a document's text at verification (see Find below): changing
it changes the digest, and adding it did (staged context
`sha256:5b9f98e0…` before, `sha256:fbed1f2f…` after, 2026-11-11), so every install
with a prepared worker image is asked to prepare it again once.

**Channel.** `render`, `theme` and `find` from the host; `ready`, `rendered`, `text`,
`size`, `error`, `interaction`, `link-request`, `escape` and `find-match` from the
frame. Nothing else exists: no backend invocation, tool, clipboard or generic key forwarding. The
frame's origin is `"null"` and proves nothing, so `StaticHtmlFrameSession` checks
the exact sender window, the per-mount nonce and generation, the protocol version,
the exact keys and the size of every message. `render` goes out once, after this
mount's own `ready`. A second `load` or `ready` invalidates the mount without
resending anything; **Retry** mounts a new iframe with a new identity. An
oscillating height or a message flood stops the mount with a stated reason.
`interaction` carries three booleans and never any selected text; `find-match`
carries two numbers.

**Find.** After `rendered`, the runtime reads the sanitized document's text and
posts it as `text` chunks, which is the only way it leaves the frame. The host
never parses artifact HTML: the session reassembles the chunks and the card
publishes the result to Find's cache and a hidden mirror, as a React text node.
The text comes from the tree rather than layout, so a closed `<details>` counts,
a hidden tab reports the same text, and `<head>`, `<style>`, `<noscript>` and the
`hidden` attribute do not count (text hidden only by CSS does). Inline elements
join their neighbours; any other element is a boundary a search does not match
across. One report per mount, whole or not at all: a chunk out of sequence means
the rate limiter dropped one, and that mount's text is abandoned. Scrolling away
keeps the text and a remounted card reads it back from the cache; Saved preview,
Source, a frame failure and a failed read withdraw it.

An open Find bar asks each rendered frame in its transcript through `find`: the
query, and the active match's occurrence if this document holds it
(`StaticDocumentFindContext`, computed from the same matches Find counts). The
frame draws every match and the active one with the CSS Custom Highlight API. The
matching repeats `findAgentChatTextMatches` over the text the frame reported, and
that text and the ranges come from one walk that remembers each character's node
and offset, so ordinals agree, including across inline elements, Unicode case
folding and the 64 Ki cut (`static-html-find-ordinals.test.ts` runs the real
runtime against the real matcher). Nothing is written into the document, so the
query never reaches its DOM and its authored CSS cannot observe it. No script of
its own runs, and `connect-src 'none'` gives the frame nowhere to send anything;
the query goes no further than `postMessage` to this mount's window and is never
stored or logged. A closed `<details>` around the active match opens and closes
again when the match moves on or Find closes, unless the reader toggled it. A
document taller than its frame scrolls inside it. The frame then reports the
match's box as `find-match`, at most ten times a second, and the transcript's
navigation refines onto it (`staticDocumentMatchRect`), until the reader moves.
The message has exact keys and a bounded query and occurrence, checked by the
frame as well as by the session, which sends a query past its limit as a clear.
A browser without the Highlight API still reveals and scrolls.

A deferred card has no frame to ask and behaves as it did before: its text still
counts if a frame reported it earlier, and the match leads to the card. So does a
query past the limit, and text hidden only by the document's own CSS, which reports
a height of 0.

**Documents the reader has not reached.** Verification stores the document's text
with the publication. After serializing the effective HTML, the preview worker runs
`staticHtmlDocumentText` on those bytes in its page (`DOMParser`, an inert
document) and returns it bounded to the 64 Ki limit; the runner refuses a longer
one, and the backend keeps it as a UTF-8 asset referenced from the revision's
`derived` row (`searchTexts`, keyed by the receipt's effective hash, kept by the
collector) and serves it as the `search-text` representation. A failed read, or a
failed write of the text asset, loses only the stored text, never the verification
(a failed write counts `search_text_unstored`). A document no card can display
gets no stored text: when the effective HTML is over the inline budget
(`STATIC_PRESENTATION_POLICY.maxDocumentBytes`, which inlined offline assets can
exceed) or the worker counted more elements than `maxElements`, the card shows its
saved preview, so the backend skips the text and `search-text` answers
`invalid_input`. The walk is a copy of the frame's,
not a shared function, because each is serialized into a page on its own;
`static-html-document-text.test.ts` runs the design runtime's serializer, the copy
and the real presentation runtime over the reference, hostile and edge-case
documents and requires the same text character for character.

While a Find bar is open with a query, `useStaticDocumentSearchIndex`
(`components/chat/static-document-search-index.ts`, called by
`VirtualizedMessageList` with `getSearchText.artifacts`) reads that text for every
`html-static` card in the loaded transcript whose text is not in Find's cache, and
puts it there exactly as the frame would (`rememberArtifactSearchBody`). Find
follows the cache, so the count, the card's mirror and the frame's later report
agree; a frame that reports first keeps its text. Each document is read at most
once per Find session, two at a time and at most 64 per session; nothing is read
until the reader searches, nothing is framed, and a read that crosses a clear of
protected content (`artifactRequestEpoch`) or a newer session generation is
discarded. A session records its generation when it starts
(`noteArtifactScopeGeneration`), so a resumed conversation whose cards are all
offscreen still accepts its own reads and fences the previous generation's. A card
the reader switched to Saved preview or Source renders no body search root, so its
document is not indexed (`cardsShowDocument` reads the occurrence's remembered view
choice, checked when the document is offered and again before its text is stored).
Nor is a document a card failed to display: a failed read, a frame over its budget
and a frame that gave up all leave the card on its saved preview, and the card
withholds the document (`withholdArtifactSearchBody`, per occurrence, kept when the
card scrolls away) so a read in flight or a later Find session cannot write the text
back. A frame that renders the document again, after Retry or on a remount,
releases it. Find never counts a match it cannot highlight. An older backend's
`staticPresentation: false` (and a build that declares the view unavailable, which
none does now) reads nothing, because its cards never show the text. A publication
verified before the text
was stored, and an older backend, answer `invalid_input`; such a document counts
once its card has shown it, as before. There is no backfill: one would launch a
browser per old document when Find opens, the cost the stored text exists to
avoid, and re-verifying a revision stores its text.

**Theme.** `--ork-*` tokens and `--ork-chart-1…8` (`readStaticHtmlThemeTokens`).
The application currently ships dark only (`class="dark"`), and verified captures
default to the same dark profile with the application's own values
(`artifact-theme-defaults.ts`; `artifact-theme-defaults.test.ts` keeps them equal to
`index.css`). Authored documents often hard-code colours, and inheriting a dark
theme's pale text would make them unreadable, so a document
adopts the application theme only if its source names an `--ork-` variable. Any
other keeps its receipt's appearance on an opaque canvas. The iframe element's
`color-scheme` always matches the document's, because a mismatch makes the browser
paint an opaque canvas over a transparent themed document.

**Budgets (`STATIC_PRESENTATION_POLICY`).**

| Budget | Value | Basis |
| --- | --- | --- |
| Displayed document | 256 KiB of UTF-8 | The design runtime's parse/serialize ceiling, which every stored effective document passed. Not `STATIC_HTML_POLICY.maxPreparedBytes` (16 MiB, source plus offline assets before rendering) or `MAX_TEXT_REPRESENTATION_BYTES` (the general text reader). |
| Elements | 5,000 | Existing static limit |
| Inline height | 120 to 1,600 px | `FRAME_CHANNEL_POLICY` |
| Size updates applied | 4 per second, latest wins | `FRAME_CHANNEL_POLICY`; the host coalesces rather than drops, so the final height always lands |
| Frames per window | 4 | Initial resource policy, qualified below; not a performance guarantee |
| Render timeout | 15 s | Then released, with retry. The saved preview stays on screen meanwhile, so it errs long: a page under a saturated host took over 5 s |
| Text for Find | 64 Ki characters, in chunks of 2 Ki | The limit of other artifact bodies. A chunk of three-byte characters stays within `FRAME_CHANNEL_POLICY.maxMessageBytes`, and a full report's 32 chunks fit its burst of 40 |
| Stored text Find reads | 64 documents per Find session, 2 reads at a time, 192 KiB each | One read per document per session; 192 KiB is the UTF-8 of 64 Ki UTF-16 units at three bytes each, so a whole text always fits one bounded read |
| Find query sent to a frame | 1,024 characters | Three-byte characters this many still fit `FRAME_CHANNEL_POLICY.maxMessageBytes`, which a test pins. Beside the runtime rather than in `STATIC_PRESENTATION_POLICY`, because that table feeds the worker's digest |

**Allocation (`stores/staticHtmlFrameSlots.ts`, over the shared `frameSlots.ts`).** Ranks, highest first:
expanded, interacting (focus, selection or pointer down, reported by the frame),
visible, held (scrolled out of view but still mounted). A holder keeps its slot
against an equal rank, so scrolling does not churn reloads; a held frame yields
only when another block needs the slot. Nothing is read or framed until the block
has been visible, so a long history preloads nothing. Retention is bounded by the
allocator and by Virtuoso's render window: this feature does not change the
virtualization, so a selection ends when Virtuoso unmounts its row, as it does for
any transcript text.

**Sizing.** The measured height is kept in the block's view state, so a revisit
reserves it instead of growing from the capture. The frame reports its root's
height rather than `documentElement.scrollHeight`, which can never shrink below
the frame's own height and would ratchet after a disclosure closes. Height changes
go through the row's normal measurement, so follow-to-end and a reader's position
behave as for any other row growth.

**States.** `loading`, `ready`, `deferred` (no free slot; saved preview, and
expansion takes priority), `expanded`, `unavailable` (over budget or not readable),
`failed` (integrity, incomplete, transport or runtime; retry offered) and `revoked`
(protected content cleared, nothing protected shown). A transport failure keeps the
valid saved preview and offers retry. A permission or deletion failure goes through
`verifyArtifactConversation` and clears the conversation's content like any other
revocation; stale cached content is never an offline fallback.

**Performance (2026-11-04).** Bundled Chromium 156.0.8078.4, headless; Intel Core
Ultra 9 285H, 16 threads, Linux, on a host shared with other running work; Vite
production builds. Three interleaved runs per target against baseline `e198fd4a7`,
over one dataset (the baseline shows the 20 static documents as saved previews),
median of per-run values:

| Metric (ms) | Typing at the tail: baseline → change | Typing with a document on screen: baseline → change |
| --- | --- | --- |
| Composer latency median | 11.85 → 12.2 (+3.0%) | 11.7 → 12.75 (+9.0%) |
| Composer latency p95 | 19.1 → 19.52 (+2.2%) | 19.01 → 19.91 (+4.7%) |
| Scroll frame interval median | 16.7 → 16.7 (0%) | 16.7 → 16.7 (0%) |
| Scroll frame interval p95 | 16.8 → 16.7 (−0.6%) | 16.7 → 16.8 (+0.6%) |

Both pass the 10% gate. The +9.0% is near the limit and the runs were noisy: per-run
composer medians with a document on screen were 16.25, 12.75 and 11.85 ms against
11.7, 14.1 and 11.35 ms, so a quieter five-run comparison would measure it better. No
long tasks while typing or scrolling in any run. Convergence passed in every run:
heap after the first rotation to the last cycle 18.8 → 19.3 MiB (baseline 18.5 →
18.9), artifact request cache 38–47 KiB (baseline 15–18 KiB), 12–14 frames loaded
over a run, none reloaded and none failed. The fixed convergence regions do not rest
on a static document, so the frame bound is also asserted by
`e2e/StaticHtmlTranscript.spec.ts`, which walks more reports than there are slots.
The gate never held four frames on screen at once: the fixture's documents are 150
messages apart, so four simultaneous frames are not separately measured.

**Limits.** A report verified before its text was stored is covered only after its
frame has rendered it in this session, so until then it matches only by its
summary. Find reads stored text only for the loaded part of a transcript, at most
64 documents per session. Text beyond 64 Ki characters is not searchable, and the
card does not say so. The text step runs in the container-isolated worker image
as in process isolation: on 2026-11-13 a prepared image read the same text, which
the backend stores as `search-text`, for the same document (the container case
of `preview-static-search-text.test.ts`;
[evidence](../development/container-qualification.md#tmux-reopen-static-search-text-and-streamed-reads-in-real-containers-2026-11-13),
to-do 7670 (retired)).
Multiple automatically executing JavaScript documents and more chart types are
out of scope.

**Publishing tool.** Publishing a visual takes two tool calls. `create_artifact`
and `update_artifact` preview the draft they store and wait up to 45 seconds for
it (`service-verification.ts`), so their answer already holds the picture, the
page's errors and the receipt; `publish_artifact` is the other call. The
inspect-and-repair step stays between them: nothing is published until the agent
asks for it, and a preview that outlasts the wait is reported as still running.
The preview is read back only for a caller that may read the artifact, checked
again after the wait: a call whose permission covers only creating or updating,
or ends meanwhile, gets the stored draft and the operation's id, not its result.
`preview_artifact` and `get_artifact_operation` remain for previewing again and
for reading such a preview. Until 2026-12-22 all four were separate calls. The
manual-test checklist collects how real agents get on
([7568](../todo/manual-test/7568-manual-test-checklist.md), 4650 (retired)
task 4).

## Rollout

`transcript_artifact_capabilities.rolloutFlags` carries four former switches.
The backend has no off switch for any of them and reports each `true`; the
fields stay so the capability contract is unchanged. The renderer still honours
a `false` from an older backend. With `richMarkdown` off, text renders and is
indexed through the plain Markdown path. With `liveInteractive` off,
interactive pages do not run and their saved previews remain. With `staticPresentation`
off, `html-static` cards show their saved preview and no document view; it is
independent of `liveInteractive`, and an older backend that does not send it
displays documents as usual. The hosted client (`apps/web-public`) shows documents
like the other clients: its build emits `static-html-frame.html`, which
`vercel.json` serves under its own sandboxed rule (`renderer-security.md`, "Static
HTML frames"). A build whose host policy cannot run the frame can still declare the
view unavailable (`ORKESTRATOR_STATIC_HTML_PRESENTATION=unavailable`,
`staticHtmlPresentationSupported`), which keeps its cards on saved previews. No
switch deletes or rewrites stored records.
