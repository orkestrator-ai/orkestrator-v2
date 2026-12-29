# Rich transcript content: user guide

What agent responses can show in a conversation, what each control does, and
the limits that apply.

## Supported content

| Content | What you see | Controls |
| --- | --- | --- |
| Code | Highlighted source (24 lines, then **Expand**, up to 400 lines inline; longer code opens in the viewer) | Copy code, Copy as Markdown, Wrap lines, Expand, Open in viewer, Run in terminal (single-line shell commands only, after you click) |
| File references in inline code | `src/app.ts:12`, `src/app.ts:12:4` or `src/a.ts#L10` become links that open the file at that line | Click; bare names, URLs and fenced code stay plain |
| Environment links | An environment or tab an agent links in its reply, in text, a list or a table | Click or press Enter to open it, on any connected machine; a message says why when it is gone or its machine is offline |
| Diagrams (Mermaid) | Rendered diagram with its source one click away | Source/Preview, Copy source, Expand, Fit, Reset zoom, pan and zoom, Download SVG / PNG |
| Tables | Scrollable table; wide tables scroll inside the message | Click a column header to sort (copies and exports keep the original order), Wrap cells, Expand, Copy as Markdown, Copy as CSV, Download CSV, Download CSV (spreadsheet-safe) |
| Callouts | Note, Tip, Important, Warning, Caution blocks with an icon and a text label | — |
| Disclosures | `<details>` sections that open and close | Click or keyboard; state is remembered |
| Images and files | Thumbnails and file cards; images keep their size while loading and say whether they are loading, blocked, denied, unavailable, too large, unsupported or could not be decoded | Gallery viewer (previous/next, zoom, fit, original size), Copy image, Download original; video and audio previews load only when you press **Load video** / **Load audio** and never autoplay; they stream from the environment (seeking fetches only what is needed; up to 2 GiB for local files, 512 MiB for container files), and where streaming is not available (for example a remote browser without a hosted content origin) files over 8 MiB offer Download original instead |
| Charts | Bar (columns, rows or one small panel per category), line, area, scatter and donut charts | Legend toggles, hover/focus values, Data table, Source JSON, Copy CSV, Download CSV / JSON / SVG, Reset view, Expand |
| Workflow snapshots | A historical **Snapshot** of a review or build run | Open live workflow, node links, table view |
| Static HTML reports | The verified document itself, as part of the reply: selectable text, sharp vector graphics, working disclosures, sized to the transcript | Hover (or tab into) the report for **Expand document** and a menu: Document, Saved preview, Source, downloads, print, diagnostics |
| Interactive HTML artifacts | The page itself, running in the reply once you scroll to it | Hover (or tab into) the page for **Stop**, full screen and a menu: Preview, Source, side panel, downloads, print, diagnostics |

## Pictures from a coordinator

A coordinator can put screenshots and other image files into its reply: ask it
to show one. This works in a project's main conversation, its side agents and
Orkestrator.

- **From where:** the project's environments and its checkout, on this machine
  or a connected one, and other folders in your home folder on the
  coordinator's own machine. Orkestrator also shows them from the projects it
  lists; its side conversations have the home folder only. An environment's
  `.orkestrator/previews` folder, where workers save screenshots, works too.
- **What:** PNG, JPEG, GIF and WebP pictures. Anything else is refused,
  whatever its name.
- **Never from:** Orkestrator's own data and the usual places for keys and
  logins, also when a link leads there. In your home folder, outside a project's
  checkout and environments, also not from hidden files and folders or
  application data (`~/Library` on a Mac, except cloud drives).
- **Turning the home folder off:** **Settings → Coordinator → Orkestrator home
  folder access** also stops pictures from other folders in your home folder, for
  every coordinator on that machine. Projects' pictures still work.
- **Limits:** 10 pictures in one go. A picture over 5 MiB or 40 megapixels is
  shown as a smaller copy, and the coordinator is told so; a file over 40 MiB or
  120 megapixels is refused. One conversation keeps up to 300 different pictures or 300 MiB. At
  that limit new ones are refused and the earlier ones stay; a new conversation
  starts with room again.
- **How long:** the conversation keeps its own copy, so a picture stays when the
  file changes or its environment is deleted. It is removed with the
  conversation or the project.

If some pictures cannot be shown, the others still appear and the coordinator
is told why for each. A connected machine with an older Orkestrator has to be
updated first.

## Expanded views

At most 50 blocks stay expanded at once. When opening another closes one,
the closed block says so and offers **Reopen**, which restores it with its
settings (hidden series, zoom, wrap, table view). An expanded diagram stays
open when you scroll away and back.

## Source is always available

Every rich block keeps its exact source. If a renderer fails, the block shows
what went wrong and the source; the rest of the message is unaffected.
Content larger than the inline limits shows a notice with the omitted amount
and a way to open or copy the full source.

## Copying and exporting

- **Copy code** copies exactly the code inside the fence (tabs, trailing
  newlines and all). **Copy as Markdown** includes a safe fence.
- **Copy as CSV** and **Download CSV** export the exact cell text.
  **Spreadsheet-safe** export prefixes cells that a spreadsheet would treat
  as formulas with `'`; it changes only the exported file.
- **Copy as CSV** (tables) and **Copy CSV** (charts) put two flavors of the
  same cells on the clipboard: the quoted CSV as plain text, for editors and
  terminals, and an HTML table, which Google Sheets, Excel and Numbers paste
  cell for cell. Spreadsheets do not parse pasted text as quoted CSV (Google
  Sheets' split-to-columns breaks on every comma), so without the HTML a
  cell containing a comma would spill into the next column. If the client
  cannot write the HTML table, it copies the plain CSV on its own.
- Chart exports always contain the full dataset unless you choose the
  filtered export, which says so.
- A downloaded HTML artifact is labelled **HTML source**: once saved it runs
  outside Orkestrator's isolation, so it is never opened automatically.
- **Copy message** copies the message text plus a one-line summary of each
  artifact, never toolbar labels or hidden duplicates.

## Inspecting drafts

Rows of the artifact authoring tools (create, update, preview, operation
status) have an **Inspect draft** action. It lists this conversation's
artifacts and shows, clearly labelled **Draft — not published**, the exact
source of the current revision (with **Copy source**), the latest
verification result with its error and diagnostic codes and locations, and
any screenshots captured when a preview failed. Drafts are never run or
published from here.

## Finding text in artifacts

Find matches an artifact's summary at once, and its chart labels, workflow
labels or Mermaid source (while the source view is open) once the card has
loaded them.

## Static HTML reports

A published static report appears in the conversation as a real document, not
a picture of one. You can select and copy its text, open its disclosures, zoom
without blur and resize the window; it fits the width of the transcript.

- **Isolated.** It runs in a sandbox with no network access, and only
  Orkestrator's own display code runs. Scripts, frames and event handlers the
  author wrote were removed when it was verified and are removed again here.
- **Theme.** A report written with Orkestrator's theme variables follows your
  theme. One written without them keeps the appearance it was verified under,
  so hard-coded colours stay readable.
- **Links.** Clicking a link never navigates. Orkestrator shows the destination
  host and opens it only when you click **Open**. Press **Escape** inside a
  report to return focus to the conversation.
- **Tall reports.** Up to 1,600 px of a report shows inline. A taller one says
  so, scrolls inside its frame and offers **Expand**. Nothing is cut off
  silently.
- **Saved preview.** The image saved at verification shows while the document
  loads, under **Saved preview**, and when the document cannot be shown. The
  card says why: over the 256 KiB or 5,000-element display limit, not matching
  its verification receipt, read incompletely, or the view failed (with
  **Retry**).
- **Several reports.** At most four documents are open per window. Others keep
  their saved preview and say so; **Open this report** shows one at once.
  Interactive pages have a limit of their own.
- **Replay.** A published report reopens from its stored bytes, including when
  the preview renderer is unavailable. Reopening shows the published revision,
  never a later draft.
- **Find.** Find matches a report's summary immediately. Once the document has
  been displayed in this session, Find also includes its text up to 64 Ki
  characters, and an open Find bar picks that text up as soon as it arrives. In a
  displayed report, Find highlights every match and scrolls to the current one,
  opening a closed section around it until you move on or close Find. A report
  waiting for a free frame shows its saved preview, so a match there leads to its
  card.

Selecting text keeps a report open while it stays in the transcript's rendered
range. As with any message, scrolling far enough away ends the selection.

## Interactive HTML artifacts

In the desktop app and in Chromium browsers that can block a page's network, an
interactive artifact starts by itself when you scroll to it. In a browser that
cannot, such as Safari or Firefox, it waits for you to press **Run** and says
why: a page could use WebRTC there to contact other computers. Its verified
preview image shows until it is ready, and again if it cannot run. The running
artifact:

- runs in an isolated sandbox with no access to your files, the conversation,
  the agent or Orkestrator's APIs;
- cannot load anything from the network, and where the browser can block it,
  cannot open any connection at all;
- can ask to open a link — Orkestrator shows the destination host and opens
  it only when you click;
- grows with its content up to 1,600 px, then scrolls inside its frame and
  offers **Full screen**;
- can be stopped at any time with **Stop**. That ends only this view; it never
  cancels agent work or deletes anything.

At most three interactive pages run in a conversation at once. Another one shows
its saved preview and offers **Run this one**, which stops another to make room;
the one you asked for last wins. A page you are using keeps running while you
scroll; any other ends when it is far enough out of view and starts again, with
its initial values, when you return. In-memory state is not saved.

From the menu you can open a page in the side panel or full screen, one at a time
per window. It starts afresh there and keeps its state while you scroll the
conversation. **Show inline** runs it in the reply again; after **Stop** the reply
shows the saved preview until you run it. The page also closes on its own when its
environment is deleted, when you switch to another environment, or when the
backend connection or session changes.

If your browser cannot reach the backend's content origin, the conversation shows
the saved preview, and **Run interactive** opens the page in that separate view.

The menu says which profile was verified (for example *dark,
768 × 480*) and whether interactions were checked by declared probes or
*not assessed*. A preview proves the artifact rendered, not that its content
is correct.

## Historical snapshots versus live state

Published artifacts appear while the conversation is open, without waiting
for the next message. If a conversation has more published artifacts than
the transcript loads, a notice says how many older ones were not loaded.

A workflow **Snapshot** shows the run exactly as it was when captured, with
the capture time and revision. It never changes. **Open live workflow**
opens a separate live view that shows connecting, live, offline or finished
states. Deleting a run keeps the snapshot; only live navigation becomes
unavailable.

## Platform notes

- Interactive pages in a conversation run in a sandboxed frame on a separate
  content origin. In the desktop app the side panel and full screen use a
  separate sandboxed browser view with its own empty session and request
  filtering.
  Browsers isolate origins but cannot guarantee CPU isolation: a runaway
  artifact can slow the tab until you press Stop.
- The hosted web client shows static reports as selectable documents, like the
  desktop and browser clients.
- Previews, Mermaid diagrams and HTML verification need the backend's
  headless Chromium. They need no Docker, unless the host is set to require it
  for interactive pages. Without Chromium, new diagrams and HTML cannot be verified, and
  agents are told so; charts, tables, code and workflow snapshots still render,
  and published static reports still display.
