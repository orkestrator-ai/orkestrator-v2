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
   own verified source hint. Status: open.
2. **Store and serve the key and the groups**: annotation field, list filter,
   a groups read command, a capability and the contract entries. Status: open
   (depends on 1).
3. **Show groups in the annotation panel**: a Components scope, a chip on
   grouped notes, and selecting a group into the batch tray. Status: open
   (depends on 2).
4. **Send one request for a group and review it per page**: the
   shared-component flag, its brief, per-page review and per-note
   resolution. Status: open (depends on 2).
5. **Qualify it**: unit, renderer and real-stack coverage with no billed
   turns; the live agent run goes to the checklist. Status: open (depends on
   3 and 4).
6. **Close the checklist item** "0047 (retired) task 7" in
   [7568](../manual-test/7568-manual-test-checklist.md) once tasks 1 to 5
   are done. Status: open (depends on 5).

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
same `src/Button.tsx:12:7` and `Button` on every page, while its ancestors
carry the page and layout files. That makes the **nearest** hint the
component and the outer hints its users.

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
  - **The nearest hint's verified path, plus its component name when the hint
    has one (recommended).** The key is `path` and, if present, `component`
    of the note's first hint, used only when that hint is `verified`.
    - Pros: matches what the Babel plugin emits (one definition file, one
      name), so every instance of a component on any page gets the same key.
      It survives edits that move lines. The name separates two components
      defined in one file. Only a path the backend found in the workspace can
      form a group.
    - Cons: two different host elements written in one component (its label
      and its icon wrapper) group together. The group view shows each note's
      line so the user can see this. A layout file's inline elements group as
      one "component".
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

- **What happens to notes without source hints?** (Most projects.)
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
    Pages are compared by page key, as everywhere else. Notes are counted
    under the panel's state filter, so by default only open notes count.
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
| `WebAnnotation.component` | Optional `{ key, path, name?, producer }`, set by the backend from the current capture's first verified hint on create and on capture replace; absent when there is no verified nearest hint. `key` is a digest of `path` and `name`, so the filter and the groups command never compare raw strings from the page. | An older renderer ignores the field. A downgraded backend ignores it; a note whose row it rewrites without the field loses its group until its next capture change. |
| `web_annotations_list` filter `componentKey` | Optional string. | Only sent when the backend advertises the capability. |
| `web_annotation_component_groups` | New `read` command: `{ environmentId, state?, includeArchived? }` → `{ generation, revision, groups, truncated }`, each group `{ key, path, name?, notes, pages, open, lastActivityAt, pageKeys }`, bounded (at most 200 groups, 20 page keys each). Stays available in read-only mode. | An older backend answers `unknown-command`; the renderer only calls it under the capability. |
| `operations.componentGroups` | Optional capability, advertised with `read`. | Absent: no grouping UI and no shared-component flag. |
| `sharedComponent` on `web_annotation_request_prepare` and on `WebAnnotationRequest` | Optional `{ source: "source-hint" \| "user", key? }`, task 4. Listed in the definition's `critical`. | Not sent without the capability. A backend that receives it but does not declare it refuses with `unsupported-field` rather than silently sending a brief without the framing. |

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
    - Cons: notes saved before this ships need a one-off backfill (next
      decision). Path and name add at most about 1.2 KB per row inside the
      32 MiB metadata quota.
  - **Compute from capture records on every read.**
    - Pros: no backfill and no stored field.
    - Cons: every groups read loads up to 2,000 capture records, and storage
      rules forbid upgrading shapes in readers.

- **How do existing notes get their key?**
  - **A one-off migration in the web-annotations store, bounded in batches
    (recommended).**
    - Pros: notes captured with hints since source hints shipped (2026-11-06)
      group at once. This is the pattern the storage rules ask for.
    - Cons: one pass reading each annotation's current capture record, once
      per environment.
  - **No backfill: only notes created or reselected after the change get a
    key.**
    - Pros: no migration code.
    - Cons: earlier hinted notes never group until someone reselects each one.

- **Serve group counts by a new command, or on each summary?**
  - **A new `web_annotation_component_groups` read command plus the list
    filter (recommended).**
    - Pros: one bounded read gives the Components scope everything it shows.
      A note change does not touch other notes' rows.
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
deleted or archived. A false group is visible but harmless until the user
sends a request, and the user can untick a note in the tray then.

**Decisions.**

- **Where does grouping show?**
  - **A Components scope in the panel's scope select, plus a chip on grouped
    notes (recommended).** The scope lists one row per group: component name
    (or the file name), path, "N notes on M pages", last activity, and the
    marking "reported by the page; path found in workspace at capture".
    Expanding a row lists its notes with their page and line. **Select
    group** adds its notes to the batch tray. Each grouped note's row and
    thread show "Shared component: Button, also noted on 2 other pages",
    which opens the scope on that group. The scope option shows only when the
    backend advertises `operations.componentGroups`.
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

- **Selecting.** **Select group** fills the tray with the group's notes and
  ticks "These notes are one shared component" in the composer. A batch of
  two or more notes picked by hand shows the same box unticked. Unticking it
  sends an ordinary batch.
- **The brief.** With `sharedComponent`, the head adds, before the
  annotations: "The user asked that annotations [1]–[N] be treated as one
  shared component used on M pages. Make one change to the shared component
  rather than separate fixes per page, unless a note needs something
  page-specific; say which. Check every listed page." The evidence block adds
  a `sharedComponent` object (source, path, name and verified flag for
  `source-hint`, each note's line and page) as untrusted data. The response
  section still asks for a response per annotation, plus one summary of the
  shared change.
- **Agent tools.** `get_annotation_request` returns `sharedComponent`.
  `report_annotation_result` is unchanged: outcomes stay per annotation.
- **Review.** The result card of a shared-component request lists its pages:
  for each note, its page, its outcome, **Open updated page** for that note's
  page and **Capture current result** for that note, with "Captured on 2 of
  3 pages". The turn-end prompt already works per note.
- **Resolution.** Each note is accepted and resolved on its own with its own
  expected revisions, exactly as today.
- **Diagnostics.** `WebAnnotationMetrics` counts shared-component requests by
  source and their note count in buckets. No path or component name enters
  metrics or logs.

**Decisions.**

- **What if a group has more than 20 notes?**
  - **Preselect the 20 most recently active open notes and say that the rest
    stay in the group; the brief states the group's total page count
    (recommended).**
    - Pros: keeps the existing request limit and brief budget. The agent
      still learns that the component is used more widely than the attached
      pages.
    - Cons: the remaining notes need a second request, whose agent may find
      the fix already made (its per-note outcome then says so).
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

- **Protocol and backend unit tests:** the key from the first hint only,
  verified only, with and without a component name; no key for unverified,
  missing, text, region and page captures; capture replace moves a note
  between groups; the backfill migration and its batching; the list filter;
  the groups command's two-page rule, state filter, archived and deleted
  exclusion and bounds; the brief with `sharedComponent` (head wording only
  for the user's choice, page values inside the envelope with `<` escaped);
  `unsupported-field` for the critical key on a backend that does not declare
  it; the bench's row count unchanged; metrics free of paths.
- **Renderer tests:** the Components scope, the chip, **Select group** with
  more than 20 notes, the composer box default and untick, the per-page
  review list, an older stored `scope` value, and everything hidden without
  the capability.
- **Real stack, no billed turns:** extend the emitter app with one shared
  component used on two routes, capture a note on each from the desktop,
  check that the group appears, survives a reload and shows in the gateway
  web client, and prepare a group request to check its brief. A request held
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

## Current state

Nothing is built. Source hints, batches, per-note results and per-note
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
section here, and otherwise follows the recommendations.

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
