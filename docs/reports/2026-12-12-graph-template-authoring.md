# Make graph templates easier to build

Design review and delivery plan · 12 December 2026 · Reviewed at `ae7e3209d` · Approved direction and implementation plan

**Start with a node and a prompt. Define what the node returns, then use that result to build the next step.** A developer should be able to draw a working, conditional graph without learning port syntax, writing JSON or configuring a model for every step up front.

Keep today's graph format, compiler, scheduler and mock runner. Change how the editor lets people use them. Save recovery drafts separately from runnable templates. Store explicitly exported structures in a global or project library. Every template keeps its own definitions.

## Decisions agreed before implementation

- New connections automatically supply the connected inputs to custom prompts. Keep manual control for existing templates. Insert individual fields when instructions need a particular detail.
- A node's **Runs when** guards that node. Choosing **Add condition** on a connection inserts a visible condition node on the selected path. Keep existing data selection upstream and the original destination on the matching outlet. Allow further ordered rules and an explicit fallback.
- **Start** owns launch inputs and parameters. **End** exposes selected results to the caller. Use the existing graph boundary representation so neither consumes a session.
- Choose one graph default agent and model. A single-agent step can override the agent, model and reasoning effort. Permissions remain local to each node, subject to existing enforcement. Panel roles retain multiple bindings.
- Author structures at an output or under **Structures**. Export to **Global library** or **Project library**. Import copies the definition, so editing or deleting a library entry cannot change another graph.
- Offer visual field selection, list filters and limits. Preserve more complex transforms in advanced JSON.
- Evolve the existing designer in place. Keep the v1 graph representation, advanced nodes, keyboard commands, existing templates and raw JSON.
- Back up unfinished drafts automatically per environment. Save updates the runnable template explicitly, with revision checks. A combined save and launch names both actions.

The review below describes the original editor at the reviewed commit. The proposed interactions are design targets. The [user guide](../architecture/graphs-user-guide.md) describes the controls available in this implementation.

## The first graph someone should be able to build

Imagine a developer who wants a review on every run and a proposed fix list only if the review calls for changes. They want the original review back either way.

1. Choose **New graph**, name it *Change review*, and click **Agent**. Name it *Review changes* and type “Review the changes. Explain your verdict and list anything that needs work.” Keep read access.
2. In **Returns**, click **Define fields**. Name it *Review note* and add the three fields below. Check the fields and example. Click **Done** and return to the same node.
3. Choose **Connect to… → End · graph result** on that output. This makes the whole review available to the caller whether or not any follow-up runs.
4. Choose **+ Next step** on the same output. Name it *Plan fixes*. The line already carries *Review note*. The new node lists its source and fields. Type “Propose a fix for each finding.” The full review is automatically included. Preview shows the sample review in the actual prompt.
5. Choose **Run when → Review note → verdict → is → revise**. The canvas now reads “Plan fixes · Run when verdict is revise.” Switch the example to *pass*. The preview says “Plan fixes would skip. The graph still returns Review note.”
6. Choose **Save and mock run** to exercise the saved graph without a model call. Check both examples. Before a real run, review permissions, workspace warnings, model bindings, limits and any required acknowledgements.

| Field | Type shown in the editor | Example | How it is used |
| --- | --- | --- | --- |
| `verdict` | Choice of `pass` or `revise` | `revise` | Determines whether Plan fixes runs |
| `summary` | Text | One edge case is missing. | Part of the review the caller receives |
| `findings` | List of text | “Test an empty list.” | Evidence for Plan fixes |

**To choose between two next steps**, start from the same review output and choose **Branch**. Set “If verdict is revise → Plan fixes” and “Otherwise → Summarize.” The editor inserts a visible branch node and connects the destinations. Both can read the review on their respective paths. The Plan fixes condition from the single-step example is redundant here. If converting an existing connection, preview its replacement and offer to move that rule onto the branch in one undoable edit. Never leave a direct edge that bypasses the branch.

## What makes this difficult today

These are observations from the implementation and a rendered example. The proposed usability targets below still need testing with people.

| Observation | Consequence for the author | Change |
| --- | --- | --- |
| A blank draft has no nodes. The editor reserves space for the library, runs, compile panel and inspector. [GraphDesignerTab](../../apps/web/src/components/graph-designer/GraphDesignerTab.tsx) | Adding the first step competes with browsing templates and reading diagnostics. | Start with one obvious action. Collapse the library and runs while editing. Keep issues and cost one click away. |
| [GraphNodeEditor](../../apps/web/src/components/graph-designer/GraphNodeEditor.tsx) puts ID, label, description and diagnostics before five agent tabs. **Runs when** is under [Execution](../../apps/web/src/components/graph-designer/GraphExecutionEditor.tsx). | Explaining one node requires opening several views. The condition is absent from its canvas face. | One inspector with inputs, prompt, run condition and outputs. Show the condition on the node. |
| The [port picker](../../apps/web/src/components/graph-designer/GraphPortsEditor.tsx) lists versioned types. [Custom types](../../apps/web/src/components/graph-designer/GraphTypeEditor.tsx) live in the template form below run outputs, with storage and budgets above the schema. | Defining a result interrupts node editing. It is easy to confuse an output name with its structure. | Put **New structure** beside the output. Use the same editor from **Structures**. Put fields first. |
| A [connection](../../apps/web/src/components/graph-designer/graph-designer-connect.ts) can create the right input, but a [custom prompt](../../packages/protocol/src/graphs/prompt-node.ts) still needs a reference. Unused inputs can produce an informational lint. | An author can connect two nodes and assume the agent sees the data. | Show “Available”, “Used in prompt” and “Used in condition” independently. Offer insertion at the cursor. |
| [New agents and gates](../../apps/web/src/components/graph-designer/graph-designer-edits.ts) start with executable example text and a rule comparing the iteration to 1. [Branch editing](../../apps/web/src/components/graph-designer/GraphKindEditors.tsx) starts with outlet names. | A placeholder can look like a finished prompt or working decision. | Use placeholder text only as a hint. Ask for the condition and destination together before committing a branch. |
| [Input renames](../../apps/web/src/components/graph-designer/graph-designer-edits.ts) update edges and predicates but can leave prompt references unchanged. [Edge transforms](../../apps/web/src/components/graph-designer/GraphStructureEditors.tsx) require JSON. | Renaming can break a previously working prompt. Basic data use can be mistaken for a transformation task. | Track affected references, offer safe repairs, and separate “insert one field” from “change what travels over the edge.” |

## How the editor should work

### A canvas for building, with one inspector

- **Getting started.** Offer Add first node, with a small working example and Describe a graph as alternatives. Keep import and duplicate in the library. Keep built-ins read-only and preserve project trust checks. Show unfinished prompts as “Add a prompt”. A blank prompt must never dispatch instructional placeholder text. Respect the current template guard when committing an edit.
- **Add or connect.** The plus on an output offers a new node, an existing node, a branch or a graph result. Keep drag-to-connect and the keyboard Connect command. Clicking a line shows the source output, target input, delivered structure, example and uses. Reconnect and disconnect show affected references first. Adding a node, its role, a matching input and the edge is one undo step.
- **Choose the right level of detail.** Show the editable name, kind, access and enforcement summary up front. Generate stable IDs and valid unique keys. Renaming a display label keeps its identifier. Keep descriptions, role details, replication, loops, retries, advanced rendering and raw JSON accessible. Keep risky permissions, external effects and required approvals visible even when details are collapsed. Never infer write access from a prompt.
- **Respect each kind.** Agents get a prompt. System actions keep their specified inputs, outputs and effect warnings. Humans get instructions and choices. Branches forward inputs. Merges and subgraphs retain their specialized forms and supported controls. Keep existing complex graphs editable without flattening them or dropping unsupported fields.
- **Stay oriented.** Empty canvas clicks clear selection. The graph title opens graph settings. Offer start inputs and parameters under **At launch** and final outputs under **Graph results**. On narrow screens, selection opens the inspector full width. Back restores position, zoom and keyboard focus. Provide visible non-drag actions, text labels for states and keyboard access to every picker and connection.

### Define a structure once, use it wherever it belongs

An **output** names one result from a node, such as `review`. A **structure** defines its fields, such as *Review note*. An **input** receives a result over a connection. A **graph result** explicitly exposes an output to the caller. A node can return several outputs, and several nodes can use the same structure.

1. **Create from either end.** From an output choose Text, Markdown, Decision, an existing structure, or New structure. From **Structures → In this template**, create one before drawing any nodes. Both entry points edit the same template definition. Creating from an output also assigns it. Cancel leaves both unchanged.
2. **Describe the fields.** Start with name, type, optional guidance for the agent and a sample value. Offer text, number, integer, yes/no, choice, nested object and list. Allow pasting an example to infer a draft, then ask the author to check ambiguous values such as an empty list or a single string that might be a choice. Validate examples and show errors beside the field. A field that may be null is still present. A missing optional input is a separate setting.
3. **Connect without retyping.** Use the actual delivered type. Create a matching input when needed. Reuse an unambiguous compatible input, or ask when there are several. Show a reason for an incompatible destination and offer only valid repairs. Explain list collection, merge insertion or conversion before applying it. Never change a consumer's declared type silently.
4. **Change with confidence.** Show **Used by** with links to outputs, inputs, prompts, conditions, transformations, graph results and sample data. Before applying a shared change, preview the impact. Offer **Update uses** or **Make a copy** with explicit selection of the affected connections. Rewrite only references the parser can identify safely. Highlight ambiguous ones for repair, including nested list scopes and advanced JSON. Keep incompatible links visible as issues, with undo. Prevent deleting a definition in use until replaced or detached.
5. **Export deliberately.** **Export to library** saves a named version of this definition for reuse. Preview what is included. Omit example payloads by default and offer a reviewed example. Never include prompts, runs, pins or live values. **From library** copies the chosen version into another template. Reuse identical definitions. On a name/version clash with different content, offer a new name or version, never silent replacement. Library edits or deletion never change saved graphs. Later adoption is an explicit import, comparison and revalidation.

### Give prompts and conditions the same vocabulary

Use one searchable field picker grouped by source node and output, with a separate section for launch values. Show types, sample values, and whether each source is connected. Select an unconnected output through **Connect and use** with a visible proposed edge. Refuse cycles and incompatible connections using the same rules as dragging. Never imply a node can read every value on the canvas.

| Intention | What the user does | Existing representation |
| --- | --- | --- |
| Include the full review | Insert data → Entire review note | `{{> input.review}}` in the custom prompt |
| Include the summary | Insert data → Review note → summary | `{{input.review.summary}}` in the custom prompt |
| Use the verdict only for scheduling | Run when → verdict → is → revise | Node `when` comparing `review.verdict` with `revise` |
| Choose a destination | Branch → If … then … → Otherwise … | Gate with ordered branches, outlets and explicit forwarding edges |
| Send only part of the object downstream | Edit connection → Select fields | A checked `pick` transform and compatible target type, where supported |

The picker translates names for each context. **Selecting one field for the prompt still delivers the whole connected object to the node.** A field selection in the prompt is never a data-access restriction. Preserve evidence framing, the locked system contract, prompt size limits and plain-text syntax for expert editing. Only offer valid paths for each use. A list can be counted or tested for emptiness in a condition. Use an item or list context to access fields of individual elements.

**Run when** defaults to “When inputs are ready.” It answers “Should this node run?” Multiple guarded nodes can run. A missing required input skips the node before its condition is evaluated. With inputs resolved, only a true condition runs it. A false or unknown result skips it. The preview should explain which case applies.

**Branch** answers “Which path should receive the result?” Evaluate rules in order, take the first true rule and otherwise follow the fallback or explicitly end that path. Show the order, forwarded data and destination on the canvas. A missing value can lead to Otherwise, so never label a fallback as success automatically. A skipped path supplies no value. A consumer with another valid producer may still run. Keep execution failures and retry policy separate from business decisions.

Both use a field, an operator suited to its type, and a matching value control. Use a dropdown for choices and yes/no, numeric comparisons for numbers and count for lists. Offer All, Any and Not when adding rules. Keep advanced predicates round-trippable. An agent can return a structured judgement. The runner evaluates the rule deterministically.

### Test before spending anything

- **Try a value** checks the current rule against sample data without saving or starting a run. Label it as a prediction. Show the matched rule or explain unknown data. An invalid sample fails validation. Never present a missing required field as a valid review.
- **Preview prompt** shows the exact custom prompt with framed sample inputs and the locked contract. Label built-in prompt stand-ins. **Save and mock run** uses the existing stored-revision path, with editable output examples or per-run overrides. Make the save explicit on dirty drafts. Show routed, skipped and simulated actions in the run view. A mock proves routing and validation, not model quality.
- **Fix problems where they occur.** An issue such as “Plan fixes uses summary, which Review note no longer returns” should open the correct reference and offer a replacement. Keep the last good view during compilation, mark stale results, and never use them to assert launch readiness. Preserve conflicts, save-as-copy, discard protection and the distinction between a structurally valid draft and a launchable graph.

## Delivery order and acceptance

| Order | Deliverable | Evidence needed before moving on |
| --- | --- | --- |
| 1 | **One complete two-node journey.** Compact canvas, node inspector, local Structures view, basic field editor, add/connect, prompt insertion, Run when and graph result. | Build the example above from blank without JSON or manually typing a path. Undo the handoff in one step. Save, reopen and verify the same prompt references and condition. |
| 2 | **Branching and safe edits.** Add Choose next, ordered rules, fallback, usage links, rename repair, mock overrides, inline diagnostics and a narrow layout. | Confirm both paths, two true rules, no match, absent required inputs, unknown comparisons, and a separate error route. Rename a field used by two nodes. Repair or undo without losing the graph. |
| 3 | **Reusable library.** Export, browse, copy into a second template, handle collisions and compare versions. | Export Review note. Reuse it twice. Modify the original, remove the library entry and verify both copies still compile and run from stored definitions. Verify export without examples and with an explicitly included example. |
| 4 | **Compatibility and rollout.** Finish guided edge transforms, complex templates, keyboard and touch checks, help and updated graph guide. | Round-trip existing templates, advanced JSON, imports, loops, fan-in, human steps, system actions and pinned subgraphs. Check trust and acknowledgements, revision conflicts, reload and inactive-run recovery. |

**Implementation boundaries.** Reuse the existing [draft and undo store](../../apps/web/src/stores/graphDesignerStore.ts), [type helpers](../../apps/web/src/components/graph-designer/graph-designer-types.ts), [schema editor](../../apps/web/src/components/graph-designer/GraphSchemaEditor.tsx), [predicate scopes](../../apps/web/src/components/graph-designer/graph-designer-scopes.ts), [prompt analysis](../../packages/protocol/src/graphs/prompt-analysis.ts), [condition compiler](../../packages/protocol/src/graphs/compile-conditions.ts) and [mock launch](../../apps/backend/src/core/graph/mock-launch.ts). Derive friendly labels and references from the same draft. Retain the existing v1 representation and preserve unknown-to-the-form constructs through the advanced editor. Use the existing predicate evaluator for previews, with shared gate-selection behavior. Keep the backend authoritative for launches.

For phase 3, add a bounded, revision-checked backend library of validated [artifact type definitions](../../packages/protocol/src/graphs/artifact-type-def.ts) through the normal storage and command contracts. Capability-gate it for older backends. Template-local editing must work without that capability. No new executor, live cross-template dependency, executable edge script or second graph format is needed.

**Proposed usability test.** Give five developers unfamiliar with the designer the review task in plain language. Compare the current and proposed editors using equivalent tasks. Alternate which editor people use first to reduce the effect of practice. Aim for at least four of five to build and mock both verdicts in ten minutes without help, JSON or syntax lookup. Ask them to predict what each node receives, what runs for each verdict, and what happens to a second template after a library edit. Record wrong predictions and backtracking even if the graph compiles. These are targets, not measured outcomes.

## Evidence and limits

Rendered the current canvas, compile panel and inspector in isolation using the real components. Compiled the two-node and branching examples. Verified two workspace revision warnings in the first example and three in the second. Checked whole-input and single-field prompt insertion, no insertion, an input rename, overlapping rules, no matching rule without a fallback, and true, false and unknown comparisons against the current evaluator and [gate selector](../../apps/backend/src/core/graph/node-gate.ts). The unknown case was a direct evaluator probe. The example schema itself requires a verdict.

The initial screens were static previews. Subsequent browser checks in an isolated profile exercised the real editor, including creating a structured output, export, connection, routing, backup, reload and saving a recovered template. No paid model call or participant study was performed. See the [user guide](../architecture/graphs-user-guide.md) and [runtime and designer reference](../architecture/graphs.md) for the current implementation.

### Implementation and verification notes

Tested in the working tree based on `ae7e3209d`. The editor uses the existing graph format, canvas and compiler. Start and End are views of the graph boundary. A branch is a gate with ordered outlets. User prompts remain editable text, and inserted fields remain visible as template tags.

- A new connection opts a custom prompt into whole-input evidence unless the author explicitly switched that option off. A top-level whole-input reference avoids a duplicate. A reference to one field still leaves the whole input available.
- Selecting **Define fields** creates and assigns a local type immediately. **Done** closes the editor. Undo reverses edits. Library imports copy a specific definition. Identical versions are reused and conflicting versions require a rename or version change.
- The **Runs when** control guards an individual step. **Connect to… → Branch · add condition** starts a new branch. **Insert condition** replaces an existing direct connection in one edit. Collected, zipped and loop-seeded inputs require an explicit gate. Advanced transforms remain editable as JSON.
- Use **Connect data** for whole inputs. The searchable **Insert data** picker also offers **Connect and insert** to add a connection and a field at once. Type usage is a summary. Complex edits such as renaming a field inside a list still require manual review. Rich inline field chips and an interactive comparison of versions remain design targets.

The following checks used local fixtures and no paid agents.

| Check | Result |
| --- | --- |
| Graph designer and store, run with `bun --cwd=apps/web test ./src/components/graph-designer ./src/stores/graphDesignerStore.test.ts --parallel=4 --only-failures` via `test:logged` | 217 passed across 34 files |
| Graph commands, launch, storage writer guards, protocol graph contract and prompt tests via `mise run test:files` | 214 passed across 9 files |
| Dialog, backend factories and graph template client via `mise run test:files` | 68 passed across 3 files after switching to the shared modal size and client factory |
| `mise run format:check`, `mise run lint`, `mise run typecheck`, `mise run contract:check`, `mise run contract:ci` | Passed |
| Isolated renderer with `graph45bef-final`, project environment → Graphs → New graph | Passed at 1700 × 1080 and 980 × 1000. Created a structured output, exported and imported a copy, added a second agent, tested both verdicts, checked an invalid sample and selected a field on the connection. Inserted a gate, recovered the draft after reload and verified the saved template. |
| Browser smoke, designer editing and designer mock specs on the isolated backend | All three passed. Covered save and reopen, revision conflict, mock execution and gateway rehydration. The separate toolbar walkthrough also verified that the nodes do not overlap and that one Undo and Redo restores both a connection and the inserted field. |

### Wider validation

- `mise run test` passed the guard stage and eight of nine groups on the rerun. The workspace group failed on the desktop deflate byte count and Antigravity permission error wording. Both failed again in the runner's isolated reruns. See `apps/desktop/tests/preview-tunnel-deflate.test.ts` and `apps/backend/src/core/agent-skills.test.ts`. This run preceded the final picker and placement refinements, which have focused unit, browser, static and guard coverage.
- `mise run test:browser` reached the 30-minute group deadline with 1,052 passes. The Key Information hydration test failed on both screen sizes in its separate file rerun (22 passed, 2 skipped and 2 failed). The same failure is documented in [the batching investigation](../../plans/network-bytes/2037-batch-invoke-for-bursts.md). A focused run of GraphRunFlow and the files affected by termination (AgentModelPicker, AgentsMdApproval and DataSavingGateway) passed 30 with 4 skips. No complete desktop or public-site result is claimed.
- The wider `browser-gateway.spec.ts` run had 14 passes, 10 skips and one failure. The capped file tree test failed again alone at line 971 waiting for “Could not load folder.” The failure trace exceeded the artifact sanitizer limit. The graph checks use the fixture project only. No production profile, paid provider turn or Docker environment was required.
