# Group annotation notes by shared component

## Task analysis

Analysed 2026-11-28 against `main` at `a8e5ea708`.

On 2026-11-28 the user answered the manual-test checklist item "0047
(retired) task 7: choose any wanted annotation product extensions". They
chose **shared-component grouping of notes**. They do not want issue-tracker
export, multi-user discussion or generated thread summaries. This file is the
design for the chosen extension. The user asked for it to be built, and for
the checklist item to be closed once it is done (task 6).

Today a note belongs to one page. When one reusable component (a button used
on ten pages) has notes on several pages, nothing connects them, and fixing
it means one request per page or a hand-picked batch that the agent is not
told is about one component. Grouping shows those notes together and lets
one request change the component once.

### Tasks

1. **Derive a component key for each note** in the backend, from the note's
   own verified, named source hint captured directly on the target. Status: done.
2. **Store and serve the key and the groups**: annotation field, list filter,
   a groups read command, a capability and the contract entries. Status: done.
3. **Show groups in the annotation panel**: a Components scope, a chip on
   grouped notes, and selecting a group into the batch tray. Status: done.
4. **Send one request for a group and review it per page**: the
   shared-component flag, its brief, per-page review and per-note
   resolution. Status: done.
5. **Qualify it**: unit, renderer and real-stack coverage with no billed
   turns; the live agent run goes to the checklist. Status: done (the live
   run is the checklist item "8339 (retired) task 5").
6. **Close the checklist item** "0047 (retired) task 7" in
   [7568](../manual-test/7568-manual-test-checklist.md) once tasks 1 to 5
   are done. Status: done (2026-12-06).

### 1. Derive a component key for each note

**Problem.** Nothing in a note says which component it is on, so the backend
cannot tell that two notes on different pages share one.

**Context.** The only evidence that names source is the development source
hint ([Development source hints](../../architecture/web-page-annotations.md#development-source-hints)).
A page opts in by emitting `data-orkestrator-source` (`path`, `path:line` or
`path:line:column`) and optionally `data-orkestrator-component`. An element
capture walks from the selected element through at most 16 ancestors and
keeps the nearest four distinct paths, nearest first
(`sourceHintsFor` in `apps/desktop/electron/browser-preview-anchor-script.ts`).
The column is dropped, `line` is kept from the nearest element with that path,
and the optional `orkestrator-source-root` meta is prefixed, so paths are
workspace-relative. Before the write the backend runs
`checkWebAnnotationWorkspacePaths` and sets `verified: true` only on hints
whose path exists in the workspace (`web-annotations/source-checks.ts`). Only
element captures carry hints; text, region and page captures have none.

The documented Babel plugin
([source-hint-emitter.md](../../development/source-hint-emitter.md)) stamps
each host element with the location of the JSX that wrote it, which is
inside the component's own file. So every instance of a `Button` carries the
same `src/Button.tsx:12:7` and `Button` on every page. An unstamped target
can still have a nearest hint from a stamped ancestor, for example when a
library renders the target under a shared layout. Some direct stamps also
omit a component name. In particular, the documented emitter's name pattern
does not recognise single-letter names such as `A` and `B`.

**Investigation.** Nearly every project emits no hints today: Orkestrator
ships no build plugin, only one to copy, and only Vite 7 and 8 are qualified.
Without hints, the anchor still records a stable `id` or `data-testid` when
unique in its root, tag, implicit role, accessible name, text and up to eight
ancestor descriptors (see
[Anchors and pins](../../architecture/web-page-annotations.md#anchors-and-pins)).
These identify an element on one page; they say little about which source
component drew it. Two "Save" buttons on different pages share tag, role and
name whether or not they come from one component, and a `data-testid` is
reused by convention as often as by component. All of these values come from
the page, so they are untrusted. The hint's path is untrusted too, except
that the backend has checked that it exists.

**Decisions.**

- **What makes two notes "the same component"?**
  - **The nearest hint's verified path and component name when captured
    directly on the target (recommended).** At capture, set an optional
    `placement: "target" | "ancestor"` on each hint from the traversal
    depth before path deduplication. Preserve it through normalisation and
    backend verification. Only the first hint can qualify. It must have
    `placement: "target"`, a backend-verified path and a non-empty
    component name. An unverified, unnamed, ancestor or provenance-less
    first hint leaves the note ungrouped, even if a later hint is verified.
    - Pros: matches what the Babel plugin emits (one definition file, one
      name), so every instance of a component on any page gets the same key.
      It survives edits that move lines. The name separates two components
      defined in one file. Only a path the backend found in the workspace can
      form a group.
    - Cons: two different host elements written in one component (its label
      and its icon wrapper) group together. The group view shows each note's
      line so the user can see this. Emitters that omit names and targets
      that only inherit hints need manual request framing.
  - **Path and line.**
    - Pros: one exact JSX site, so the label and the icon wrapper stay apart.
    - Cons: any edit above that line between two captures splits the group
      until the older note is reselected. A Babel line also differs between
      a component's root element and the element the user clicked inside it.
  - **Component name only.**
    - Pros: works for emitters that write a name but no usable path.
    - Cons: names collide across folders (`Card`, `Item`, `Row`). The name is
      never checked by the backend, so a page can write any name.
  - **Any shared path among a note's four hints.**
    - Pros: groups the most notes.
    - Cons: every note under a shared layout or page file joins one group,
      which is the false grouping this feature must avoid.

- **What happens to notes without qualifying source hints?** (Most projects.)
  - **No automatic group. A batch request can be marked by the user as "one
    shared component" (recommended, task 4).**
    - Pros: no false groups from guesswork. The user's own choice is human
      intent, so the brief can state it as an instruction. It costs nothing
      to store beyond the request record. The existing All pages scope and
      batch tray already let a user pick notes on several pages.
    - Cons: no discovery: the user has to remember that a component has notes
      elsewhere. The grouping lives only on the request, not on the notes.
  - **Persistent manual groups** that the user creates and adds notes to.
    - Pros: grouping and discovery for every project, hints or not.
    - Cons: a new stored collection, membership edits, rules for deleted,
      archived and continued threads, and sync hints for a second object
      type, for an organising step the user has to do by hand anyway.
  - **Heuristic suggestions** from anchors (same `data-testid`, or same tag,
    role and accessible name on different pages), shown as "possibly the same
    component" until the user confirms.
    - Pros: some discovery without hints.
    - Cons: the identity is guessed from untrusted page values. A confirm step
      is needed on every suggestion. It needs a tuning loop with real usage
      data that does not exist yet.
  - **Nothing for hint-less notes.**
    - Pros: smallest build.
    - Cons: the request framing, the most useful part, would be unavailable
      to most projects.

- **When does a set of notes with one key count as a group?**
  - **Two or more notes with the key, on at least two pages (recommended).**
    Pages are compared by page key, as everywhere else. Count notes after
    applying the same filters used for expansion and selection (task 2),
    so by default only visible, open, unarchived notes count.
    - Pros: this is the cross-page case the feature exists for. Two notes on
      one page are already listed together by the This page scope, so they
      would only add noise. A dynamic route (`/products/1` and `/products/2`
      rendered by one file) does count as two pages, which is right: one
      template, one fix.
    - Cons: two notes on two instances of one component on the same page do
      not show as a group. The user can still batch them and tick "one shared
      component".
  - **Two or more notes with the key, on any pages.**
    - Pros: also covers repeated instances on one page.
    - Cons: every page file with two inline notes becomes a "component"
      group.

### 2. Store and serve the key and the groups

**Problem.** The panel lists notes 20 at a time per filter
(`ANNOTATION_PAGE_SIZE`, `listQueryFor` in `AnnotationList.tsx`), and
`WebAnnotationSummary` does not carry source hints: they are in the capture
record. A renderer cannot count a group across up to 2,000 notes without
fetching every capture.

**Context.** Metadata lives in one envelope store per environment
(`web-annotations/store-layout.ts`); each annotation is one row, and the
capture bodies are immutable records. A commit writes only the rows it
changes ([Commit cost](../../architecture/web-page-annotations.md#commit-cost)),
and `payloads.bench.test.ts` asserts that a create writes the same rows at
1 and 1,900 notes. Storage rules: an older record shape is upgraded once by a
migration, never by a reader on every load
([storage.md](../../architecture/storage.md)). The `web-annotations` domain is
defined at version 1 (min 1). A new command does not bump the domain. A new
optional field can be ignored by older peers; a field that an older receiver
must not silently ignore is listed in the definition's `critical`
([version-compatibility.md](../../architecture/version-compatibility.md#tolerant-reader-and-critical-fields)).
Capabilities gate each annotation extension
(`WebAnnotationCapabilities.operations`, `packages/protocol/src/web-annotations.ts`).

**Investigation.** The design needs these wire changes, all additive inside
version 1 of `web-annotations`:

| Change | Shape | Older peer |
| --- | --- | --- |
| Source hint `placement` | Optional `"target" \| "ancestor"` recorded by the capture traversal. Missing means unknown. | An older peer may omit or drop it. Unknown placement is ineligible for grouping. |
| `WebAnnotation.component` | Optional `{ key, path, name, producer }`. On create or capture replace, derive it from the current element capture's nearest hint when it has target placement, a verified path and a non-empty component name. Otherwise omit it. `key` is a digest of the normalised `[path, name]` pair. | An older renderer ignores the field. A downgraded backend ignores it; a note whose row it rewrites without the field loses its group until its next capture change. |
| `web_annotations_list` filter `componentKey` | Optional string. | Only sent when the backend advertises the capability. |
| `web_annotation_component_groups` | New `read` command with `environmentId`, the shared filters, and either a list query with an optional cursor or a lookup by `key`. A list returns `{ generation, revision, groups, nextCursor }` with at most 200 groups. A lookup returns `{ generation, revision, group, selection }`, where `group` is null if the key no longer qualifies and `selection` contains at most 20 eligible note summaries (task 4). Each group has `{ key, path, name, notes, pages, open, lastActivityAt }`. Stays available in read-only mode. | An older backend answers `unknown-command`; the renderer only calls it under the capability. |
| `operations.componentGroups` | Optional capability, advertised with `read`. | Absent: no grouping UI and no shared-component flag. |
| `sharedComponent` on `web_annotation_request_prepare` and on `WebAnnotationRequest` | Optional discriminated value `{ source: "source-hint", key } \| { source: "user" }`, task 4. Listed in the definition's `critical`. | Not sent without the capability. A backend that receives it but does not declare it refuses with `unsupported-field` rather than silently sending a brief without the framing. |

Use the list's normalised cross-page filter and matcher for aggregation,
keyed lookup, expanded lists and preselection: `state`, `destinationTabId`,
`importedOnly`, `includeHidden` and `includeArchived`. The destination
matches the default destination or active request destination as it does
today. Deleted notes are always excluded. Expansion adds `componentKey`
and uses the normal member cursor. Preselection starts from the same full
filtered member set and applies the additional request eligibility rules in
task 4. The Components scope never sends a current-page restriction.

Sort group rows by latest activity descending, breaking ties by key. Bind
the opaque list cursor to the normalised filter, environment, generation and
revision, with the last sort position. A changed snapshot or filter requires
a fresh first page. A keyed lookup applies the same two-page threshold and
does not depend on which overview pages the client has loaded.

Nothing here adds a compatibility path to retire, so no row goes in the
version-compatibility Register. The capability check is the permanent
tolerant reader, as for `resultDiffs`. The client capability matrix in
[web-page-annotations.md](../../architecture/web-page-annotations.md#client-capability-matrix)
gains grouping on every client that reads: desktop, web and iOS all read
groups from the backend, and only capture stays desktop-only.

**Decisions.**

- **Store the key on the annotation, or compute it on read?**
  - **Store `component` on the annotation row at commit (recommended).**
    - Pros: the list filter and the groups command read only annotation rows.
      The row is already written on create and capture replace, so the
      bench's row count does not change. The key follows the current capture,
      so Reselect target moves a note between groups naturally.
    - Cons: each eligible row duplicates bounded source fields, accounted
      for at their serialised size under the existing 32 MiB environment
      quota.
  - **Compute from capture records on every read.**
    - Pros: no backfill and no stored field.
    - Cons: every groups read loads up to 2,000 capture records, and storage
      rules forbid upgrading shapes in readers.

- **How do existing notes get their key?**
  - **Leave existing rows as stored and derive the key on a qualifying new
    capture, including Reselect target (recommended).**
    - Pros: earlier hints lack placement and cannot reliably establish target
      provenance. An upgrade adds zero bytes, preserves write headroom and
      has no partial backfill, progress marker or retry. Ordinary writes to
      old notes keep their existing quota behaviour.
    - Cons: legacy notes require reselection to join an automatic group.
      They still support manual shared-component requests.
  - **Backfill earlier hints in batches.**
    - Pros: could save a manual reselection if legacy captures established
      target provenance.
    - Cons: legacy captures lack that signal. Scanning them yields no
      qualifying keys, and batching alone would not cap the total quota cost
      of writing derived metadata.

Capture replacement sets or clears the field in the same quota-checked
commit as the capture change. If that transaction exceeds capacity, surface
the existing quota error and keep the previous capture and component
metadata. A retry runs under the same quota check.

- **Serve group counts by a new command, or on each summary?**
  - **A new `web_annotation_component_groups` read command plus the list
    filter (recommended).**
    - Pros: bounded pages expose every group. A chip can open its group
      directly. A note change does not touch other notes' rows.
    - Cons: one more command in the contract manifest and the renderer's sync
      refetch.
  - **Group counts on every `WebAnnotationSummary`.**
    - Pros: no new command.
    - Cons: creating or resolving one note would change the counts on every
      other member, so their rows and `metadataRevision` would churn and the
      commit-cost guarantee would break.

### 3. Show groups in the annotation panel

**Problem.** The user has no place to see a component's notes together.

**Context.** The Notes panel (`AnnotationPanel.tsx`, `AnnotationList.tsx`)
has a scope select (`BrowserAnnotationScope` is `"page" | "all"`), a state
filter, destination and imported filters, and a selection that persists
across pages and filters by id. `BatchReviewTray.tsx` holds up to
`maxRequestAnnotations` (20) notes, counts their images and opens the
`RequestComposer`. The thread lists hints under "Source candidates", each
marked "path found in workspace at capture" or "path not confirmed"
(`AnnotationThread.tsx`). Web and iOS clients list, reply, request and review
but cannot capture.

**Investigation.** Groups are a view of notes, not a new object: a note joins
when a create or Reselect target gives it the key, and leaves when it is
reselected onto other source, resolved (it leaves the default open count),
deleted. Archiving removes the note from the default view. With Include
archived enabled, its note remains visible in the group.

**Decisions.**

- **Where does grouping show?**
  - **A Components scope in the panel's scope select, plus a chip on grouped
    notes (recommended).** The scope lists one row per group: component name
    and path, "N notes on M pages", last activity, and the
    marking "reported by the page; path found in workspace at capture".
    Expanding a row lists its notes with their page and line under the same
    filters. **Select group** preselects eligible notes (task 4). Each
    grouped note's row and thread show "Shared component: Button, also noted
    on 2 other pages", which opens the scope with a keyed lookup using the
    current filters. If the group stopped qualifying, show that it is no
    longer available under those filters. The scope option shows only when
    the backend advertises `operations.componentGroups`.
    - Pros: reuses the panel's list, selection and tray, so web and iOS get it
      too. The chip gives discovery from the page the user is on.
    - Cons: the scope select gains a third value, and the stored pane filter
      a new one (`BrowserAnnotationPanelFilter` is persisted per pane, so an
      older renderer reading `scope: "component"` must fall back to `page`).
  - **Chip and thread line only.**
    - Pros: smallest change.
    - Cons: no overview of which components have notes; the user follows one
      chip at a time.
  - **A separate component view outside the panel.**
    - Pros: room for a cross-page map of each component.
    - Cons: a new surface to build, navigate to and qualify, away from the
      preview the notes are about.

- **Can the user take a note out of a group?**
  - **No stored exclusion; untick the note in the tray before sending
    (recommended).**
    - Pros: nothing new to store or sync. A group never causes an action on
      its own, so a false member costs one untick.
    - Cons: a false member keeps showing in the group until it is reselected
      or resolved.
  - **A stored "not this component" flag per note.**
    - Pros: the group view stays clean once corrected.
    - Cons: a new annotation field with rules for when it expires (a later
      Reselect onto the same file); worth it only if false members turn out
      to be common.

### 4. Send one request for a group and review it per page

**Problem.** A batch request today briefs each note on its own; the agent is
not told the notes are one component, so it may fix the same thing once per
page, in different ways.

**Context.** Batches exist: up to 20 annotations per request, reserved in one
commit, each with its own selection, evidence and response
([Requests](../../architecture/web-page-annotations.md#requests)). The brief
(`web-annotations/brief.ts`) keeps host intent in its head (`## Annotations`,
one `### [n]` per note) and page material as JSON inside
`<orkestrator_web_annotation_evidence>` with every `<` escaped; its
`## Response requested` asks for one response per annotation, never merged.
Results carry per-annotation outcomes and app-observed after-captures per
annotation; **Capture current result**, the turn-end prompt and **Open
updated page** work per note; acceptance is per note and checks expected
revisions ([Review and resolution](../../architecture/web-page-annotations.md#review-and-resolution)).
Only a human resolves. A settled batch offers **Send remaining work…**
(`followUpOf`).

**Investigation.** Nearly everything a group request needs already exists as
a batch. What is new is a request-level flag, its framing in the brief, and a
per-page view on the result card. The trust split matters: the user's choice
to treat the notes as one component is human intent and belongs in the
brief's head; the component's path and name came from the page and stay in
the evidence block.

The design:

- **Selecting.** The keyed read applies the same note-level eligibility
  rules as manual selection, including excluding archived notes even when
  they are visible. Reuse prepare's unconditional eligibility checks on the
  backend. Destination-, operation- and revision-dependent checks still
  run during preparation. Disable **Select group** when no members can be
  selected or request selection is unavailable. When the tray is already
  populated, label the action **Replace selection with group**. The action
  replaces the tray with the eligible picks from the current group and
  filters, up to the existing cap.
- **Framing.** A group selection defaults to source-hint framing when the
  selected notes span at least two page keys. A group with just one eligible
  note can still prepare an ordinary request. Clear automatic framing if
  the selection drops below two pages or includes a note with another or a
  missing key. A manual batch of two or more notes starts with the shared
  component box unticked. An explicit check on a manual or mixed batch
  uses `source: "user"`. Unticking sends an ordinary batch.
- **Preparation.** For `source: "source-hint"`, the backend checks the
  final selection, including any notes populated by follow-up or retarget
  defaults. Every selected note's current capture must match the requested
  component key at the expected revision and capture ID, and the selection
  must span at least two page keys. Reject a stale or mismatched selection
  with an actionable error before compiling a shared brief or issuing a
  sendable preparation. Derive evidence from that snapshot and preserve
  the existing revision checks through dispatch. Follow-up and retarget
  never inherit automatic framing without revalidation.
- **The brief.** With `sharedComponent`, the head adds, before the
  annotations: "The user asked that annotations [1]–[N] be treated as one
  shared component. This request includes notes on M pages. Make one change
  to the shared component, and call out any note that needs a page-specific
  fix. Check every listed page." M counts distinct
  page keys represented in the final selection. The evidence block adds
  a `sharedComponent` object (source, path, name and verified flag for
  `source-hint`, each note's line and page) as untrusted data. The response
  section still asks for a response per annotation, plus one summary of the
  shared change.
- **Agent tools.** `get_annotation_request` returns `sharedComponent`.
  `report_annotation_result` is unchanged: outcomes stay per annotation.
- **Review.** The result card of a shared-component request lists its pages:
  for each note, its page, its outcome, **Open updated page** for that note's
  page and **Capture current result** for that note, with "Captured on 2 of
  3 selected pages". Notes outside the request stay in the group. The
  turn-end prompt already works per note.
- **Resolution.** Each note is accepted and resolved on its own with its own
  expected revisions, exactly as today.
- **Diagnostics.** `WebAnnotationMetrics` counts shared-component requests by
  source and their note count in buckets. No path or component name enters
  metrics or logs.

**Decisions.**

- **What if a group has more than 20 eligible notes?**
  - **Cover distinct pages first, then fill remaining slots by activity
    (recommended).** Rank eligible notes by latest activity descending
    with note ID as a tie-breaker. Take the first note for each distinct
    page in that order, up to the request limit. Fill unused slots with
    the highest-ranked remaining notes. Show selected note and page counts
    alongside the filtered group totals. In the expanded member list,
    mark pages with no selected note as outside this request, including
    pages whose notes are all ineligible. The normal member paging keeps
    that evidence reachable when the group exceeds the request limit.
    - Pros: keeps the existing request limit and brief budget while
      spreading attached evidence across as many pages as possible.
    - Cons: some notes remain outside the request. When there are more
      eligible pages than slots, some pages also remain for later review.
  - **Raise the limit for shared-component requests.**
    - Pros: one request for any group.
    - Cons: the 64 KiB intent budget and the attachment limits were sized for
      20; more notes push evidence out of the brief.

- **How are a group request's notes accepted?**
  - **Per note only, as today (recommended).**
    - Pros: acceptance stays a human look at each page, with the existing
      revision checks; no new command.
    - Cons: one click per page for a large group.
  - **Also "Accept all captured", resolving every note that has an
    after-capture in the current result, each with its own expected
    revisions and refused per note when stale.**
    - Pros: one click once every page has been captured and looked at.
    - Cons: a bulk resolve is easy to press before looking at each capture,
      and needs a new batched resolve command with partial-failure display.

### 5. Qualify it

**Problem.** Grouping must not group unrelated notes, must not leak paths,
and must work on every client and across reload and inactive environments.

**Context.** Testing rules are in
[testing-guide.md](../../development/testing-guide.md) and
[agent-testing.md](../../development/agent-testing.md). The real-stack
Electron spec already serves an app built from the documented emitter with
the real Vite CLI and captures it through the desktop
(`web-annotations-electron.spec.ts`, `source-hint-emitter-vite-app.ts`). The
gateway spec covers web review in Chromium and WebKit
(`web-annotations-gateway.spec.ts`). Billed provider turns are not allowed in
automated runs.

**Investigation.** Coverage by layer:

- **Protocol and backend unit tests:** preserve capture placement through
  the wire and verification. Derive the key only from the nearest hint when
  it is direct, verified and named. Cover missing provenance, an ancestor
  fallback, unnamed hints from two components in one file, a nearer
  unverified hint followed by a verified ancestor, and text, region and
  page captures. Verify capture replacement moves or ungroups a note.
  Upgrade and reopen a legacy environment just below the metadata quota:
  verify no grouping writes, unchanged quota usage, and ordinary content
  and draft writes that still fit. Verify a rejected over-quota reselection
  retains its previous capture and grouping.
- **Group query and selection tests:** verify state, archive, hidden,
  destination and import filters agree across counts, the two-page
  threshold, expansion and preselection, with deleted notes always
  excluded. Filter a two-page group to one destination or imported notes
  on one page and check that it no longer qualifies. Page through 201
  qualifying groups, look up the last group by key without loading its
  overview page, and reject a cursor after a filter or revision change.
  Check that twenty newer notes on one page and an older note on a second
  produce a selection covering both. With more than twenty pages, check
  bounded picks and the reporting of omitted pages.
- **Request tests:** reject mixed, missing-key and stale source-hint
  selections at prepare, including after follow-up or retarget defaults
  are applied. Explicit user framing can prepare a mixed manual batch.
  Verify the brief and review counts use only selected pages. Keep page
  values inside the evidence envelope with `<` escaped. Check
  `unsupported-field` for the critical key, unchanged bench row counts
  and metrics free of paths.
- **Renderer tests:** open a chip for a group beyond the first overview
  page. With Include archived enabled, keep archived members visible and
  select only the live member for an ordinary request. Disable the action
  when every member is archived. Preselect an unrelated note, replace the
  selection with a group and check that the unrelated note is absent. Add
  it back manually and confirm automatic framing clears. Check selected
  and total page counts, pages outside the selection, composer defaults and
  untick, per-page review, older stored scope and capability gating.
- **Real stack, no billed turns:** extend the emitter app with one shared
  component used on two routes, capture a note on each from the desktop,
  check that the group appears, survives a reload and shows in the gateway
  web client, and prepare a group request to check its brief. Capture two
  different unstamped widgets under the same stamped layout on different
  routes and verify those notes form no group. A request held
  by an unsent chat draft (`compose-draft`, as the gateway spec's batch case
  does) is enough to check the request card without a provider turn.
- **Live agent run (billed):** one shared-component implement request on a
  real provider, reviewed on each page. It goes to the manual-test checklist
  when the build lands, with the capability matrix row to fill in.

**Decisions.**

- **How far does automated qualification go?**
  - **Unit and renderer tests plus the real-stack emitter app run above, with
    the live agent run as a checklist item (recommended).**
    - Pros: covers capture to brief on the real stack without billed turns.
    - Cons: whether an agent really makes one shared change is proved only by
      the later live run.
  - **Unit and renderer tests only.**
    - Pros: fastest.
    - Cons: the desktop capture of a shared component on two routes, which
      is the whole premise, would never run end to end.

### 6. Close the checklist item

**Problem.** The 7568 item that recorded the user's choice is still open.

**Context.** The user asked on 2026-11-28 that the item "0047 (retired)
task 7" be closed once the grouping feature is done. The item now records
their answer and points here.

**Investigation.** None needed.

**Decisions.** None. The build that finishes tasks 1 to 5 ticks or removes
the item, following the checklist's own convention for answered items, and
retires this file.

## Assumptions and decisions

### Task 1. Capture provenance and identity

Require explicit target placement and a component name. Legacy and
path-only hints remain source candidates for individual notes and manual
batches. The grouping rule favours avoiding shared-layout and same-file
collisions over grouping every stamped note.

### Task 2. Upgrade and group reads

Add no migration writes because the legacy records lack the required
provenance. Use a revision-bound overview cursor and a keyed lookup so
chips and overview paging can share the filtered group calculation.

### Task 3. Existing tray selection

Make replacement explicit when the tray contains notes. This gives the
user a predictable set of picks from the group, and manual toggles can
still build an ordinary batch across groups.

### Task 4. Evidence coverage

Keep the existing request limit. Prioritise one eligible note per page,
and show the filtered group's wider coverage in the panel. The agent
brief and result card use the selection that can actually be reviewed.

### Build, 2026-12-06: the user's answers

On 2026-12-06 the user chose every recommended option: the key is the
nearest hint's verified path plus component name when captured on the
target; no automatic group for notes without qualifying hints, with
"treat as one shared component" for any batch (`source: "user"`); a group is
two or more notes on two or more pages; `component` is stored on the
annotation at commit with no backfill; a new read command plus a list
`componentKey` filter; a Components scope and a chip; no stored exclusion
(untick in the tray); over twenty eligible notes, distinct pages first, then
latest activity; acceptance stays per note; qualification is unit, renderer
and real-stack emitter runs with no billed turn, the live run going to the
checklist.

### Task 2. Protocol additions

Chose a separate protocol module (`web-annotations-components.ts`, exported
as `@orkestrator/protocol/web-annotations-components` and re-exported from
`web-annotations`) for the component types, limits, qualification and
preselection helpers. The alternative, adding them to `web-annotations.ts`,
would have pushed that file past the 2000-line limit. The preselection is in
the protocol so the backend and the renderer's test backend use one rule.
`sharedComponent` is a critical prepare field, so an older backend refuses it
rather than silently sending an unframed request.

### Task 3. Group reads in the renderer

Chose a revision-keyed read hook (`useWebAnnotationComponentGroups`) over
adding groups to the synced cache. Groups are a derived read; refetching when
the synced revision or generation moves keeps them current after any change
(including from another client) without a second sync protocol. Identical
reads (several chips of one group) share one request per revision. A group's
members reuse the ordinary list registration with `componentKey`.

### Task 3. Chip wording

The chip's visible label is "Button · also on 2 other pages", because the
longer "Shared component: Button, also noted on 2 other pages" truncated in
the default panel width; the long form is its accessible name.

### Task 4. Retarget and follow-up framing

A retarget keeps the old request's framing (ticked, and still checked by the
backend against the reused selections). A follow-up does not inherit it,
because its notes are a subset the backend chose and may no longer qualify;
the user can tick the box again.

### Task 4. Per-page review placement

The per-page list sits on the request card of every selected note's thread,
above the ordinary result review. It names each note's page, outcome and
capture, with "Open page" and "Review note"; it has no accept button, so
acceptance stays per note.

### Task 5. Real-stack run without a window

Node mbp3 runs Electron specs only with visible windows (the headless mode is
Linux-only), and test windows must stay hidden there. So the real-stack run
is a headless integration test
(`apps/desktop/tests/source-hint-component-groups.integration.test.ts`): the
real Vite dev server and emitter, real Chromium, the desktop's own anchor
script and capture parser, and the real backend service (save, group,
restart, prepare). The Electron spec's source-hint expectations were updated
for `placement` but not run here; the panel itself is covered by the
component suite (`e2e/AnnotationComponentGroups.spec.ts`).

## Current state

Built on 2026-12-06 (tasks 1 to 6). Formerly: nothing is built. Source hints, batches, per-note results and per-note
resolution already exist, so the build is mostly a key, a view and a
request flag. Rated Low in the folder index: it is an optional extension and
nothing breaks without it, although the user asked for it to be built.

## Constraints and rationale

- A group is a view and a preselection. It never sends, resolves or changes a
  note by itself.
- The component path and name come from the page and stay untrusted evidence
  everywhere, including the brief. Only the user's choice to treat notes as
  one component is stated as an instruction.
- A verified path proves only that the path existed in the workspace at
  capture, not that the element came from it. The UI and the brief say so.
- No path, component name or note text in metrics or logs.
- Only a human resolves, one note at a time unless the user chooses bulk
  acceptance (task 4).

## Open questions

The decisions above each carry a recommendation, so an agent can build
without asking. On 2026-11-28 the coordinator is putting the main ones to the
user: the key (task 1), notes without hints (task 1), the two-page threshold
(task 1), where groups show (task 3), leaving a group (task 3), groups over
20 notes (task 4) and bulk acceptance (task 4). A builder uses the user's
answers where they exist, records them in an "Assumptions and decisions"
section here, and otherwise follows the recommendations. The review
decisions above record the correctness requirements used to refine them.

## Related

- [web-page-annotations.md](../../architecture/web-page-annotations.md):
  source hints, anchors, requests, review, capability matrix and known
  limitations.
- [source-hint-emitter.md](../../development/source-hint-emitter.md): the
  Babel plugin whose output the key relies on.
- [Manual-test checklist](../manual-test/7568-manual-test-checklist.md): the
  item "0047 (retired) task 7", which records the user's choice and stays
  open until this is done (task 6).
- 0047 (retired 2026-11-18): the extensions to-do this choice came from;
  `git show 91a51ce19^:docs/todo/previews-and-annotations/0047-web-annotation-extensions.md`.
- [8306-non-desktop-annotation-capture.md](8306-non-desktop-annotation-capture.md):
  capture outside the desktop, which grouping does not need.
