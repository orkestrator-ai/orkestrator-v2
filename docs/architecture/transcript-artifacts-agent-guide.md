# Transcript artifacts: agent tool guide

Orkestrator's ordinary agent tool server (`orkestrator`, injected for Claude,
Codex, OpenCode, Cursor, Grok and Pi) exposes seven artifact tools. They are
the only way to put durable, verified rich content into a conversation. This
guide is the long form of the tool server's instructions.

## Choosing a visual

| The reader needs | Use | Shown as |
| --- | --- | --- |
| A flow, architecture, sequence or relationship diagram | A ` ```mermaid ` fence, or a `mermaid` artifact when durable | Rendered diagram |
| A bar, line, area, scatter or donut chart | A ` ```chart ` fence, or a `chart` artifact when durable | Native chart with data table |
| A bespoke report with mixed text, timelines and graphics | `html-static` with HTML, CSS and inline SVG | The verified document, inline and selectable |
| A calculator, filterable dashboard or other authored JavaScript | `html-interactive` | The page itself, running in the reply once it scrolls into view |
| A photograph, screenshot or requested image file | A Markdown image | Image |

A chart fence holds exactly one `ChartSpecV1` object, for example:

````markdown
```chart
{"schemaVersion":1,"kind":"bar","title":"Passing tests","description":"Passing tests per suite.","xAxis":{"kind":"category","label":"Suite"},"yAxis":{"label":"Tests"},"categories":[{"id":"unit","label":"Unit"},{"id":"browser","label":"Browser"}],"series":[{"id":"passed","label":"Passed","points":[{"categoryId":"unit","value":40},{"categoryId":"browser","value":8}]}]}
```
````

Each kind has its own fields, listed in the [chart example](#chart-example-runnable)
and in `AGENT_CHART_SPEC_SHAPES`. `valueLabel` belongs to a donut, and a bar series
holds `points`, not `values`.

Do not funnel every visual into HTML: the simpler paths are faster to write and
need no verification. Choose a visual when it helps answer the question.

The shared system instructions every provider receives carry the fence half
of this choice (`AGENT_VISUAL_OUTPUT_INSTRUCTION`) and one line pointing at
the artifact tools. `AGENT_CHART_DESIGN_INSTRUCTION` adds a few lines on
designing a chart: which form suits which question, how to title it and how to
order it. Claude is also told to load its bundled `dataviz` skill before
drawing one, when it has it. Each artifact kind's rules (the `html-static` display
budget and theme variables, `html-interactive` dependencies and probes, the
payload shapes) are sent once, in `create_artifact`'s description, which every
provider with the tools receives; the tool server's instructions point at it
too (network-bytes 2030). Read-only coordinators do not receive the system
block; their own prompt carries one line on visuals, and they have five of the
artifact tools ([coordinator.md](coordinator.md#visuals)).

## Interactive cards

When the person must choose, fill in, select, review or approve something
precise, call `present_interaction` instead of asking in prose. The card is
rendered by Orkestrator's trusted controls; exploring it (opening previews,
sorting, selecting) costs no model call, and only an explicit submission
reaches you, later, as a follow-up message carrying an
`<orkestrator_interaction_result>` envelope. Do not wait or poll for it. A
decision is the person's preference, never a permission grant.

| The person needs to | Kind |
| --- | --- |
| Pick between 2-8 options, with previews | `choice` |
| Provide several related values | `form` |
| Adjust a plan's steps and scope | `plan` |
| Select rows of findings or results | `collection` |
| Keep, revise or question parts of a diff | `code-review` |
| Accept a result or ask for another change | `result-review` |
| Edit a specification with you | `document` |
| Act on failed tests | `diagnostics` |
| Ask about part of a chart | `chart-selection` |
| Ask about components of a diagram | `diagram` |
| Send a calculator's chosen values | `widget-result` (with an `html-interactive` artifact that calls `orkestratorArtifact.proposeResult`) |
| Challenge the evidence behind a recommendation | `evidence` |
| Agree and then judge a definition of done | `criteria` |
| Choose between parallel implementations | `alternatives` |
| Retry or stop a graph-run stage | `workflow-actions` |

Keep a one-line question in prose when a card adds nothing. Reference large
data (images, reports) as artifact revisions in the spec instead of inlining
it; each spec error names its JSON path. `update_interaction` publishes a new
revision (new evidence, a revised plan, a newer result, a reply to a comment
thread); it cannot change what the person owns (their thread entries, their
acceptance decisions, preserved document sections). `read_interaction_result`
returns every submitted decision with its structured result. The full model is
[rich-interactions.md](rich-interactions.md).

A minimal choice:

```json
{"requestKey":"layout-1","kind":"choice","title":"Findings layout","spec":{"questions":[{"id":"layout","prompt":"Which layout should I implement?","options":[{"id":"list","label":"Focused list","preview":{"kind":"artifact","description":"List mockup","ref":{"kind":"artifact","artifactId":"art_example0001","revision":2}}},{"id":"board","label":"Visual board"}]}]}}
```

## Static reports (`html-static`)

The verified effective document is displayed in the transcript. Write it for
that:

- **Self-contained.** HTML, CSS and inline SVG. Scripts, frames, event handlers
  and executable URLs are removed, and nothing loads over the network. Use
  `data:` URLs for images and fonts.
- **Within the display budget.** At most 256 KiB of UTF-8 and 5,000 elements. A
  document over it keeps its saved preview and source but is not displayed.
- **Fluid.** No fixed outer width. A media query sees the transcript's width, so
  a single-column layout for narrow frames works.
- **Let content set the height.** Do not put `height: 100vh` on the root; a frame
  sized to its content would chase it. Up to 1,600 px shows inline, and a taller
  report scrolls inside its frame with an Expand action.
- **Native disclosures are fine.** `<details>`/`<summary>` work, and the frame
  follows their height.
- **Links** need a real click and the reader's confirmation; they never navigate
  the frame. Prefer showing the information to linking to it.
- **Include the numbers as text.** Give a table or text alternative beside a
  drawing, and `role="img"` with an `aria-label` on a meaningful `<svg>`.

- **Part of the reply.** The page sits directly in your message, with no card or
  title bar around it: leave out a page background, an outer card, outer padding
  and a heading that repeats the artifact's title. The body has no margin.

Theme variables. The preview defines every one at the application's own values
(`artifact-theme-defaults.ts`), so the picture you inspect has the colours the
reader sees.

| Variable | Meaning |
| --- | --- |
| `--ork-foreground`, `--ork-muted-foreground` | Text |
| `--ork-background`, `--ork-card`, `--ork-muted` | Surfaces |
| `--ork-border` | Rules and hairlines |
| `--ork-primary`, `--ork-accent` | Emphasis and links |
| `--ork-success`, `--ork-destructive` | Status |
| `--ork-chart-1` to `--ork-chart-8` | The native chart palette of the current theme |
| `--ork-font-sans` | The readable sans-serif stack |

Naming any `--ork-*` variable opts the document into the application theme: its
canvas becomes transparent over the transcript, and its default text follows the theme.
A document that names none keeps the appearance of its verification profile on an
opaque canvas, so hard-coded colours stay readable. Do not mix the two by setting
a dark text colour with no background in a themed document.

The preview is a separate rendering under its profile: dark and 768 px wide by
default, the widest a reply gets, captured as tall as the page. Inspect it for
layout and content; a theme or width change later is a new presentation of the
same revision, never a new verification.

```json
{
  "kind": "html-static",
  "html": "<!doctype html><html><head><title>Costs</title><style>body{color:var(--ork-foreground,#18181b);font-family:var(--ork-font-sans,system-ui)}.bar{fill:var(--ork-chart-1,#2563eb)}</style></head><body><h1>Costs</h1><svg viewBox=\"0 0 300 20\" role=\"img\" aria-label=\"Model A 60 percent\" style=\"width:100%;height:auto\"><rect class=\"bar\" width=\"180\" height=\"20\"/></svg><table><tr><th>Model</th><th>Share</th></tr><tr><td>Model A</td><td>60%</td></tr></table></body></html>"
}
```

A visual is in the conversation only once `publish_artifact` succeeds. A draft
preview, a file path or a statement in your reply does not publish anything, and
HTML, SVG and JavaScript code fences stay source.

The tool server's instructions say at connection time whether this host can
verify HTML and Mermaid. If it cannot, `preview_artifact` answers
`renderer_unavailable`: say so and use a fence or a chart artifact instead.
Publications already made still display from their stored bytes.

## Markdown or an artifact?

Use **plain Markdown** for ordinary answers: prose, small code fences,
tables, callouts (`> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`, `> [!WARNING]`,
`> [!CAUTION]`), `<details>`/`<summary>` disclosures, and small ` ```mermaid `
diagrams or ` ```chart ` fences holding one `ChartSpecV1` JSON object. These
render natively in the transcript and need no tool call.

Use an **artifact** when the result should be durable, verified, revisable or
interactive:

| Kind | Use for | Verification gate |
| --- | --- | --- |
| `chart` | A bar, line, area, scatter or donut chart of supplied data | Strict schema + deterministic native render |
| `mermaid` | A larger or durable diagram | Syntax parse + bounded isolated render |
| `workflow-snapshot` | A snapshot of an existing Multi Review or Build pipeline run | Backend captures the run itself |
| `html-static` | A designed static page, report or mock-up, displayed as a document | Static sanitizer + supervised visual preview |
| `html-interactive` | An offline calculator, simulation, explorable diagram or mini tool | Executable-package validation + supervised preview + your declared probes |

Facts that matter:

- HTML code fences in Markdown **never execute**; they render as source.
- Mermaid math labels (`$$…$$`) are not supported (HTML labels are off and
  Mermaid's math plugin is not bundled); a preview fails with `math_labels_unsupported`. Write
  the expression as plain text or Unicode instead (`x² + y²`).
- `html-interactive` previews run wherever `html-static` ones do. A host can be
  set to require the container worker; without the worker there, the preview
  answers `renderer_unavailable` and the source is kept.
- A published `html-interactive` page starts by itself when the reader scrolls
  to it in the desktop app and current Chrome, so its first state must already be
  useful. In Firefox, Safari and older Chromium the reader sees the saved
  preview and presses **Run page** first. Rules for layout and theme
  variables are those of [static reports](#static-reports-html-static).
- `html-static` strips every authored script, frame and event handler.
- `html-interactive` must work offline: a preview that makes a network request
  fails (WebRTC included). A published page runs in an isolated sandbox whose
  policy refuses requests such as fetch, WebSocket and images in every
  browser. WebRTC is refused only where the browser enforces the page's
  [network block](transcript-artifacts-runtime.md#the-network-block); elsewhere the
  reader is told that the page can use the network. Do not tell anyone that a page
  has no network access everywhere. It has no storage shared with Orkestrator, no access to tools, files or the
  conversation. Dependencies are limited to Orkestrator's pinned offline
  manifest (`d3@7.9.0`, `chart.js@4.5.1`), declared in `dependencyIds`. A
  classic `<script>` uses their globals (`d3`, `Chart`); a
  `<script type="module">` may also `import` them by bare specifier. Every
  other import (relative, URL, `node:`, dynamic `import()`) is rejected.
- Workflow facts come from the backend. You name a run; you never author its
  nodes, statuses or results.
- A rendered preview is not proof that content is correct. A chart shows the
  numbers you supplied; a screenshot does not prove an interaction works —
  declare probes for that.

## The lifecycle

`create_artifact` → inspect what it returned → `publish_artifact`. Creating a
draft also previews it: the answer carries the operation's status, the picture,
the size of the page, the errors it logged and, on success, the `receiptId`
publishing needs. To fix something: `update_artifact`, which creates the next
immutable revision and answers the same way. Its `draft` is a
patch: give only the fields to change (`title`, `summary`, a whole `payload`,
`assets`) and the rest keep the values of revision `expectedRevision`, its
assets as `asset_<sha256>` references. A draft with title, summary and payload
is a full replacement. Include asset references to keep those assets, or omit
assets to clear them. A `workflow-snapshot` update always gives `payload`. The merged
draft is validated as a whole, exactly as a create is (network-bytes 2031). Nothing is published automatically. Publishing requires the current
head revision and a successful receipt for exactly that revision.

Every mutating call takes a `requestKey` you generate once and **reuse on
retry** after a timeout. The same key with the same arguments returns the
original result; with different arguments it fails with
`idempotency_conflict`.

The repair budget is the initial preview plus at most two corrective
revisions per requested output. When it is exhausted, report the final
failure with the diagnostics; the draft source stays inspectable.

### create_artifact

```json
{
  "requestKey": "chart-suites-1",
  "draft": {
    "title": "Illustrative test outcomes",
    "summary": "Passed tests per suite for two synthetic runs.",
    "payload": { "kind": "chart", "spec": { "...": "ChartSpecV1, below" } }
  }
}
```

Returns `{ artifactId, revision: 1 }` with the outcome of its preview: the
fields of `get_artifact_operation` below, `captures` (each capture's index and
size), and the capture itself as an image block when your client supports
images. The call waits up to 45 seconds for the preview. If it is still running
then, `status` says so: read it with `get_artifact_operation`. A preview that
could not start is reported as `previewError`, and the draft is stored all the
same. `next` names the call that follows, by the failure's `retryClass`:
`update_artifact` when the source needs an edit, `preview_artifact` when the same
draft can be previewed again, and `null` when neither would help. A connection
that may not read artifacts gets the draft and the `operationId` without the
preview's result. HTML drafts may list
`assets: [{ name, assetRef }]`, where `assetRef` is an upload the user staged
for this conversation (`stg-…`); never a path or URL. Workflow snapshots use
`"payload": { "kind": "workflow-snapshot", "workflowId": "multi-review", "runId": "<id>", "expectedWorkflowRevision": "<optional>" }`.

### preview_artifact

`{ requestKey, artifactId, revision, profile? }` returns an `operationId`
immediately. `create_artifact` and `update_artifact` already preview, so this is
for previewing again: after a capacity error, after a preview that ran out of
time during its probes, or under another profile, such as light or 390 px wide. `profile` defaults to dark, 768 × 480, scale 1; the capture
grows to the height of the page. One preview verifies one profile.

### get_artifact_operation

`{ operationId, includePreviewImage?, captureIndex? }` returns the durable
status (`queued`, `running`, `succeeded`, `failed`, `cancelled`,
`interrupted`), bounded diagnostics with codes and locations, probe results,
and evidence references. With `includePreviewImage: true` an image block of
the receipt capture (or a failed-preview diagnostic capture) is added when
your client supports images (`imageDelivery: "attached-if-supported"`).
Visual inspection is always reported as `not-assessed`: an attached image is
not an assessment. A `receiptId` appears only on success.

### publish_artifact

`{ requestKey, artifactId, expectedRevision, receiptId }` publishes exactly
that revision and returns the durable reference. Retrying returns the same
publication; it never creates a second transcript item.

### get_artifact, cancel_artifact_operation

`get_artifact` returns metadata, or a bounded UTF-8 `sourceRange` slice with
`nextOffsetBytes`/`omittedBytes`. `cancel_artifact_operation` stops queued or
running verification; it never deletes or unpublishes anything.

## Errors

Errors are `{ code, message, retryClass, fieldErrors?, currentRevision? }`.
`retryClass` tells you what to do: `after-edit` (change the source),
`after-refresh` (re-read state, e.g. `revision_conflict`, `preview_stale`; for a
failed preview, preview the same revision again),
`transient` (retry the same key later), `never`.

## Chart example (runnable)

This is synthetic data, not project metrics:

```json
{
  "schemaVersion": 1,
  "kind": "bar",
  "title": "Illustrative test outcomes",
  "description": "Synthetic fixture: three suites, two recorded runs.",
  "sourceNotes": ["All numbers are synthetic test data."],
  "xAxis": { "kind": "category", "label": "Suite" },
  "yAxis": { "label": "Passed tests", "unit": "tests" },
  "categories": [
    { "id": "unit", "label": "Unit" },
    { "id": "integration", "label": "Integration" },
    { "id": "browser", "label": "Browser" }
  ],
  "series": [
    { "id": "a", "label": "Run A", "points": [
      { "categoryId": "unit", "value": 40 },
      { "categoryId": "integration", "value": 12 },
      { "categoryId": "browser", "value": 8 }
    ] },
    { "id": "b", "label": "Run B", "points": [
      { "categoryId": "unit", "value": 44 },
      { "categoryId": "integration", "value": 12 },
      { "categoryId": "browser", "value": null }
    ] }
  ]
}
```

Every bar series has exactly one point per category; use `null` for a
missing observation. Line/area x values strictly increase per series;
`utc-time` x values are integer epoch milliseconds. No colours, SVG, CSS,
URLs or formatter functions are accepted.

To compare several things across several categories, use small multiples: one
panel per category, each a list of labelled horizontal bars on one scale.

```json
{
  "schemaVersion": 1,
  "kind": "bar",
  "layout": "small-multiples",
  "sort": "descending",
  "title": "Illustrative benchmark scores",
  "description": "Synthetic scores with a 95% interval. Longer is better.",
  "xAxis": { "kind": "category", "label": "Benchmark" },
  "yAxis": { "label": "Score", "unit": "%" },
  "categories": [
    { "id": "code", "label": "Coding" },
    { "id": "science", "label": "Science" }
  ],
  "series": [
    { "id": "a2", "label": "Model A2", "group": "Acme", "points": [
      { "categoryId": "code", "value": 71.7, "low": 69.8, "high": 73.5 },
      { "categoryId": "science", "value": 64.2, "low": 61.9, "high": 66.4 }
    ] },
    { "id": "a1", "label": "Model A1", "group": "Acme", "points": [
      { "categoryId": "code", "value": 58.1 },
      { "categoryId": "science", "value": 60.3 }
    ] },
    { "id": "b1", "label": "Model B1", "group": "Bolt", "points": [
      { "categoryId": "code", "value": 66.4 },
      { "categoryId": "science", "value": null }
    ] }
  ]
}
```

Optional fields of a bar chart; leave them out for plain columns:

| Field | Values | Effect and limits |
|---|---|---|
| `orientation` | `vertical` (default), `horizontal` | Horizontal suits long names and rankings. At most 144 bars |
| `layout` | `grouped` (default), `small-multiples` | Small multiples are always horizontal, need two or more series, and take at most 24 categories |
| `sort` | `none` (default), `ascending`, `descending` | Orders the bars in each category, or the categories when there is one series. The data view and CSV keep source order |
| `series[].group` | Text | Series of one group share a colour and a legend entry. Not for vertical bars when two series share a group: they would look the same |
| `points[].low`, `points[].high` | Numbers | An interval drawn as a whisker. Give both, around a non-null `value` |

Panels share one scale, so put measures with different units (a score and a
cost) in separate charts.

## Interactive example with probes

```json
{
  "kind": "html-interactive",
  "html": "<label>Tasks <input type=range min=0 max=20 value=5 data-artifact-test=tasks></label> <label>Minutes per task <input type=number value=12 data-artifact-test=minutes></label> <p>Total: <output data-artifact-test=total>60</output> minutes</p><script>const t=document.querySelector('[data-artifact-test=tasks]'),m=document.querySelector('[data-artifact-test=minutes]'),o=document.querySelector('[data-artifact-test=total]');function u(){o.textContent=String(Number(t.value)*Number(m.value))}t.addEventListener('input',u);m.addEventListener('input',u);</script>",
  "probes": [
    { "op": "expect-text", "target": "total", "equals": "60" },
    { "op": "set-number", "target": "tasks", "value": 8 },
    { "op": "expect-number", "target": "total", "equals": 96 },
    { "op": "set-number", "target": "minutes", "value": 0 },
    { "op": "expect-number", "target": "total", "equals": 0 }
  ]
}
```

Probes target unique `data-artifact-test` identifiers only
(`[A-Za-z][A-Za-z0-9_-]{0,63}`), at most 20 steps, each bounded to two
seconds in which the page could run. Operations: `click`, `set-number`, `fill`, `expect-text`,
`expect-number` (with optional `tolerance`), `wait-visible`. Every declared
probe must pass for a receipt; a failing probe returns the exact step and
observed value plus a diagnostic capture. `probe_out_of_time` is different: the
preview's whole time limit came before the step could finish, which usually
means a busy machine. The error's `retryClass` is then `after-refresh`: preview
the same revision again before changing the page, and look for something that
blocks the page if it happens again. If the page also raised errors or made
blocked requests, the diagnostics list them and the class is `after-edit`. Use `addEventListener`, not
inline `on…=` attributes (the policy forbids inline handlers). Reference
supplied assets as `artifact-asset:<name>`.

## Dependencies and module imports

| `dependencyIds` entry | Classic global | Module specifiers |
| --- | --- | --- |
| `d3@7.9.0` | `d3` | `"d3"` |
| `chart.js@4.5.1` | `Chart` | `"chart.js"`, `"chart.js/auto"` |

Declare every dependency you use, whether through its global or an import:
importing `"d3"` without `"d3@7.9.0"` in `dependencyIds` fails with
`undeclared_dependency` and the id to add. Only static `import` declarations
of the specifiers above are allowed, in `<script type="module">` only. These
fail with `unresolved_import`: relative or absolute paths, URLs, `data:`,
`node:`/`bun:` built-ins, other packages (including `d3-selection` or
`chart.js/helpers`), `require()`, and any `import()` (including
`await import("d3")`). Inline your own helpers in the module script instead.

```json
{
  "kind": "html-interactive",
  "dependencyIds": ["d3@7.9.0", "chart.js@4.5.1"],
  "html": "<svg id=bars width=320 height=120></svg><canvas id=line width=320 height=160></canvas><p>Bars: <span data-artifact-test=bars>0</span></p><script type=\"module\">import * as d3 from \"d3\"; import { Chart } from \"chart.js\"; const data = [3, 7, 4]; const x = d3.scaleBand().domain(d3.range(data.length)).range([0, 320]).padding(0.2); d3.select('#bars').selectAll('rect').data(data).join('rect').attr('x', (_, i) => x(i)).attr('width', x.bandwidth()).attr('y', (d) => 120 - d * 10).attr('height', (d) => d * 10); document.querySelector('[data-artifact-test=bars]').textContent = String(data.length); new Chart(document.getElementById('line'), { type: 'line', data: { labels: ['a', 'b', 'c'], datasets: [{ label: 'Tasks', data }] }, options: { animation: false, responsive: false } });</script>",
  "probes": [{ "op": "expect-number", "target": "bars", "equals": 3 }]
}
```

`import Chart from "chart.js/auto"` also works. The Chart.js build already
registers every chart type, scale and plugin, so `Chart.register(...registerables)`
is accepted but does nothing. A module script and a classic script share the
same library instance. Module scripts run after the document is parsed, as
in any browser. They may use top-level `await` on values, not on imports.

## Shared registrations

Where a provider's tool connection is environment-wide rather than per tab
(OpenCode), the dispatch instructions carry an artifact-only
`scopeCapability`. Pass it unchanged as the `scopeCapability` argument. It
grants nothing beyond artifact operations for this conversation and turn,
and it expires. A coordinator's connection already names its conversation, so its
tools do not have the argument.

## Workflow turns

A Multi Review reviewer, a build-pipeline stage (including its reviewers and
consolidation) and a feature-planning turn publish too. Their artifacts
belong to that workflow session's own transcript, and their cards appear
there beside the publish call (in a planning chat, at the point the turn
published them).

- On OpenCode the same tools on `orkestrator` are used, with the
  `scopeCapability` from the turn's instructions.
- On the other providers a turn whose `orkestrator` server is the
  workflow-result server also has an `orkestrator-artifacts` server with the
  same seven tools. It is already bound to this conversation and turn: omit
  `scopeCapability`. Its tools work in read-only review turns; they never
  change the repository and never submit or replace your workflow result,
  which still goes only through the result tool your instructions name.
- The authority ends with the turn. A later turn of the same session gets a
  fresh one and can still read and repair the session's earlier artifacts.
