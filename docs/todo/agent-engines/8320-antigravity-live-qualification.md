# Antigravity live qualification

## Task analysis

Analysed 2026-11-22 against `main` at `eb6343f3a`. Follows the Antigravity
integration (pinned `agy` 1.5.12 on the ACP bridge;
[agent-engines.md](../../architecture/agent-engines.md#antigravity)), which was
built and tested without a signed-in Antigravity account.

Updated 2026-12-08 against `main` at `c9a58b95e` with items 4 to 6 of the
[2026-12-07 Antigravity review](../../reports/2026-12-07-antigravity-review.md)
(Orkestrator at `1ab38cc`): the proxy-call identity
capture joins task 2, first-turn tool delivery and its grant and
workflow-result cases join task 3, and completion versus provider failure
versus background work and steering versus Stop join task 5, each with its
acceptance cases. The review's changes 1 to 3 (shell command status, agy's
question forms, `update_steps` as plan updates) are built separately by two
parallel pipelines and are not tasks here.

### Tasks

1. **Qualify an interactive session on a signed-in host**: prompt, native edit, question, Stop, reload, resume, inactive environment. Status: open (depends on 7568).
2. **Record the signed-in session shapes the bridge has not seen**: `configOptions`, model and thinking IDs, mode IDs, tool-call metadata, usage, and the identity agy's proxy call carries for an Orkestrator tool. Status: open (depends on 1).
3. **Prove HTTP MCP tool delivery with `--process-per-session`** on the first prompt, per tab and per grant, including a rotated grant, one workflow-result submission and a refused stale attempt. Status: open (depends on 1).
4. **Decide a container route for Antigravity**. Status: open (depends on 1).
5. **Qualify steering, elicitation, turn completion and workflow results**, then lift the matching gates: part A the gates, part B completion versus provider failure versus background work, part C steering distinct from Stop. Status: open (depends on 2 and 3; standard `elicitation/create` and `session/fork` were built on 2026-12-03 against a fake agent and are offered, so only their signed-in qualification is left for them).

### 1. Qualify an interactive session on a signed-in host

**Problem.** Every Antigravity path was proved against a fake ACP agent and
the real binary's signed-out `initialize`, never against a signed-in agy.

**Context.** The bridge assumes a stored login (`agy acp --login`) serves
session requests without an ACP `authenticate` call, because agy's
`authenticate` starts an interactive browser sign-in. A wrong assumption
shows as every session reporting sign-in required on a signed-in machine.

**Investigation.** Observed on 1.5.12 with a throwaway `HOME`: `session/new`
answers `-32000 Authentication required` at once without a login;
`authenticate` with `oauth-personal` waits for a browser (or answers
`-32603 No browser is available`). The login itself is in the OS keyring.

**Decisions.**

- **How readiness learns of a login.**
  - **From agy's answer to a session request, re-asked after a minute (recommended).**
    - Pros: no keyring access, no browser opened, works for every auth method.
    - Cons: a just-completed sign-in shows as signed out for up to a minute.
  - **Read the OS keyring entry (`gemini` / `antigravity`), as another ACP client does.**
    - Pros: immediate and file-free.
    - Cons: a native keyring dependency in the backend, a platform-specific secret read, and a second interpretation of agy's storage to keep current.

### 2. Record the signed-in session shapes the bridge has not seen

**Problem.** Mode filtering, model and thinking options and the question form
are built from another ACP client's source and agy's documentation, not from recorded agy
traffic.

**Context.** `session-config.ts` keeps unknown mode IDs; Antigravity's
approval-policy modes (`auto`, `accept-edits`) are filtered by name in
`antigravity-acp.ts`.

The 2026-12-07 review adds one shape to capture: how agy's proxy call names
an Orkestrator tool. agy may wrap an MCP tool call in its own call carrying
`ServerName`, `ToolName` and `Arguments`; if it does, that is the qualified
identity of the tool the model invoked (which server, which tool), and the
backend's existing attempt-key and grant checks should apply to it as they
do to a direct MCP call.

**Investigation.** Not started: needs task 1's signed-in run, with
`ACP_BRIDGE_RECORD_*` replay recording if the bridge's recorder is used. The
proxy-call shape is not in the signed-out 1.5.23 handshake Orkestrator
records; only a signed-in tool call can show it.

Acceptance for the proxy-call capture:

- The recording holds at least one agy tool call that invoked an Orkestrator
  tool, scrubbed, in the replay corpus
  ([8313](8313-provider-replay-recorded-corpus.md)).
- If `ServerName`, `ToolName` and `Arguments` (or equivalents) are present,
  the bridge extracts the qualified identity, and a replay test shows the
  attempt-key and grant checks refusing a call whose identity does not match
  the tab's grant.
- If they are absent, the task records that, and identity rests on the
  per-tab MCP connection alone (task 3).

**Decisions.**

- **Where the observed shapes are kept.**
  - **A scrubbed replay fixture beside the existing ACP corpus (recommended).**
    - Pros: replayed by the conformance tests on every change.
    - Cons: needs the scrubber run and a careful diff before committing.
  - **Prose in upgrade-agents.md only.**
    - Pros: no fixture review.
    - Cons: nothing fails when a shape changes.
- **How a proxy call's identity is used.**
  - **Extract `ServerName`/`ToolName` when agy sends them and apply the existing attempt-key and grant checks to that identity (recommended).**
    - Pros: the same checks as every other provider; a call cannot claim another tool's identity.
    - Cons: one more agy-specific shape at the engine boundary, to re-check at each bump.
  - **Rely on the per-tab MCP connection only.**
    - Pros: no agy-specific parsing.
    - Cons: the bridge cannot tell which tool a wrapped call meant until the MCP server sees it, so a tool card can be wrong.

### 3. Prove HTTP MCP tool delivery with `--process-per-session`

**Problem.** agy advertises `mcpCapabilities.http` only with
`--process-per-session`; whether Orkestrator's tools then reach the model,
under the right tab's grant, is unproved.

**Context.** The bridge passes the tab’s HTTP MCP connections on
`session/new` and `session/resume` only when agy advertises HTTP transport.
A server listed in the handshake or in agy's tool list is not proof that a
tool was invoked; only the backend seeing the call is
([review, item 4](../../reports/2026-12-07-antigravity-review.md#4-exercise-a-real-orkestrator-tool-on-the-first-prompt)).

**Investigation.** Not started. Acceptance cases, each verified at the
backend (the tool result and the tab the call came from), not from the
transcript:

- **First-turn delivery.** Two disposable tabs with different grants each
  call an allowed tool on the first prompt; each call is attributed to its own
  tab, and a tool outside a tab's grant is refused for that tab.
- **Rotated grant.** Resume one tab with a rotated grant and repeat: the call
  succeeds under the new grant and the old grant is refused.
- **Workflow-result submission.** In a purpose-built workflow qualification
  run, submit one valid result to the active attempt; it is accepted once.
- **Stale attempt.** A submission for a stale attempt is refused and does
  not reach the active attempt.
- **Artifacts.** Artifact tools are tested separately from mail and workflow
  tools.

Save scrubbed recordings of these runs in the replay corpus
([8313](8313-provider-replay-recorded-corpus.md)). The signed-in run is an
item in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md).

**Decisions.**

- **What to do if HTTP MCP does not deliver.**
  - **Report it as a runtime notice and keep the session usable without Orkestrator tools (recommended).**
    - Pros: honest, and ordinary chat still works.
    - Cons: mail and workflow tools stay unavailable.
  - **Build a stdio MCP relay, as another ACP client does.**
    - Pros: tools work regardless.
    - Cons: a new process to own, bound and secure.
- **Whether to adopt another ACP client's `tool_search`/`tool_call` relay or its five-second profile-server readiness wait.**
  - **Only if a recorded run shows the matching failure: the relay when agy does not expose the tab's tools to the model, the wait when the first prompt races the MCP server (recommended).**
    - Pros: no extra moving part unless it fixes a seen fault.
    - Cons: a fault seen only on a slow host could need a second run to reproduce.
  - **Adopt both pre-emptively.**
    - Pros: matches a design already in use elsewhere.
    - Cons: a fixed wait on every first prompt, and a relay whose identity checks duplicate the backend's.

### 4. Decide a container route for Antigravity

**Problem.** `start_antigravity_server` refuses: the host login is in the OS
keyring and cannot be copied into a container.

**Context.** The image already installs the pinned `agy`, so only the
credential route is missing.

**Investigation.** Not started.

**Decisions.**

- **Container credential route.**
  - **A container-local `agy acp --login` into retained container state (recommended).**
    - Pros: no host secret leaves the host keyring.
    - Cons: one sign-in per container, and a new retained path to trace.
  - **Copy the keyring-less token file from a host that has one.**
    - Pros: no second sign-in.
    - Cons: most hosts have a keyring, and the token has no OAuth client to refresh it.

### 5. Qualify steering, elicitation, turn completion and workflow results

**Problem.** Steer, standard `elicitation/create`, pipelines, Multi Review,
coordinators, goals, suborks, mail and public-CLI completion are gated off
for Antigravity until proved. Two of them need behaviour settled first: when
a turn counts as complete (public-CLI completion, workflow completion), and
how a steer differs from Stop.

**Context.** The gates are `PIPELINE_UNQUALIFIED_AGENTS`,
`QUALIFIED_WORKFLOW_RESULT_TOOL_PROVIDERS`, `UNQUALIFIED_COORDINATOR_PLATFORMS`,
`GOAL_QUALIFIED_PLATFORMS`, `agentMailCapabilities`, `PROVIDER_COMPLETION`
and `nativeAgentCapabilities`.

**Investigation.** Not started. The task has three parts.

**Part A: the gates.** Lift each gate only after its surface passes on a
signed-in run; workflow-result delivery (task 3) and reconnect are qualified
before Antigravity is admitted to pipelines or Multi Review.

**Part B: completion versus provider failure versus background work**
([review, item 5](../../reports/2026-12-07-antigravity-review.md#5-separate-prompt-completion-provider-failure-and-background-work)).
A pending human decision, an active background command and a finished turn
each get their own completion rule. ACP signals are preferred. Where the pin
hides an error (a provider failure reported as `end_turn`), the bridge may
look it up in agy's native SQLite history: read-only, scoped to the session,
only rows since the prompt began, isolated from the bridge's own state, and
tolerant of a missing, rotated or unfamiliar file. A failure is never
inferred from assistant prose. Acceptance cases, in each of which the
transcript, activity indicator, dispatch journal and workflow completion
agree:

- a normal short turn;
- a command that outlives its prompt;
- a late approval;
- a user waiting beyond five minutes on a question (the bridge's interaction
  deadline);
- user Stop;
- a provider error masked by `end_turn`;
- an ordinary assistant message that quotes the same error text (not a
  failure).

Child completion, idle and reactivation are tested separately: agy 1.5.23
may report sub-agents through native `invoke_subagent` or swarm tool shapes
rather than standard ACP `subagent_update`s.

**Part C: steering distinct from Stop**
([review, item 6](../../reports/2026-12-07-antigravity-review.md#6-mid-turn-steering-distinct-from-stop)).
On agy 1.5.0 or later (from the handshake's `agentInfo.version`), a steer is
a second `session/prompt` into the active turn, not `session/cancel` first;
the queue stays the fallback when support is uncertain. The Antigravity steer
capability is enabled only when both the bridge and the UI pass. Acceptance
cases:

- with a slow command running and a child active, steer: the child survives,
  the steer is delivered once, and replies attach to the right user message;
- race a steer with the prompt ending: delivered once, into the turn or as
  the next turn, never lost and never twice;
- Stop still cancels the turn.

The signed-in runs of parts B and C are an item in the
[manual-test checklist](../manual-test/7568-manual-test-checklist.md);
recordings go to the replay corpus
([8313](8313-provider-replay-recorded-corpus.md)).

**Decisions.**

- **Order of lifting gates.**
  - **Workflow results first, then pipelines and Multi Review, then mail and suborks (recommended).**
    - Pros: each depends on the one before it.
    - Cons: coordinators stay unavailable longest.
  - **All at once after one live sweep.**
    - Pros: one qualification run.
    - Cons: one failure blocks every surface.
- **How a provider error hidden behind `end_turn` is detected (part B).**
  - **A read-only, session-scoped lookup of agy's native SQLite history since the prompt began, only where ACP signals are missing (recommended).**
    - Pros: reports a real failure as a failure; no write to agy's state; a missing or unfamiliar file just means no failure is claimed.
    - Cons: reads an undocumented store that can change at any bump, so it needs a recorded fixture and a check at each upgrade.
  - **Treat every `end_turn` as success.**
    - Pros: no extra reader.
    - Cons: a failed turn completes a workflow step as if it had worked.
  - **Match error text in the assistant's reply.**
    - Pros: simple.
    - Cons: an ordinary message quoting the error would fail the turn; rejected by the review.
- **How a mid-turn message is sent (part C).**
  - **A second `session/prompt` into the active turn on agy 1.5.0 or later, with the queue as fallback when support is uncertain (recommended).**
    - Pros: the running child and command survive; matches how agy steers.
    - Cons: needs the race with the turn ending handled so the steer is delivered exactly once.
  - **Keep queueing every follow-up (today).**
    - Pros: no new path.
    - Cons: no steering at all.
  - **`session/cancel`, then a new prompt.**
    - Pros: works on any ACP agent.
    - Cons: that is Stop; it kills the child and the running command.

## Assumptions and decisions

### Task 5: standard elicitation and fork offered before the signed-in run (2026-12-03)

The 2026-12-03 agent upgrade moved agy to 1.5.23, which advertises
`sessionCapabilities.fork` and asks questions through standard ACP
`elicitation/create`. The ACP bridge now answers `elicitation/create` with the
same MCP form and link cards as Grok's `_x.ai/mcp/elicit` (timeouts,
disconnects and closing sessions decline), and drives standard
`session/fork` when the agent advertises it. `nativeAgentCapabilities` lists
`mcp-form` and `mcp-url` for Antigravity and turns `fork` on; a session whose
agent does not advertise fork reports it and the backend narrows the tab with
`capabilityLimits.withoutFork`. Chosen because leaving the bridge to refuse
elicitation (`-32601`) made agy fall back to asking in chat, and the bridge
paths are covered by fake-agent tests; the signed-in check is still task 1 and
the live items in 7568. Steer, workflow results and the other gates in this
task are unchanged.

### Tasks 2, 3 and 5: the 2026-12-07 review folded in (2026-12-08)

The review's items 4 to 6 and the proxy-call capture were added to the
existing tasks 2, 3 and 5 rather than as new numbered tasks, because
[docs/README.md](../../README.md#maintaining-the-folders) adds new work only
to new files and these items narrow and specify work those tasks already
held (tool delivery in task 3; steer, workflow results and public-CLI
completion in task 5). Their signed-in runs were added to the manual-test
checklist under this file's tasks 3 and 5, because they need a real login.
The review's additional improvements went to new to-dos 8355, 8361, 8366,
8368 and 8372. Statuses are unchanged: every task here still waits on the
signed-in run.

## Constraints and rationale

- Never claim a boundary or capability the bridge has not been seen to hold;
  an unqualified surface stays explicitly unavailable.
- Never start agy on the host while presenting it as a container's agent.
- A server or tool listed in a handshake is not proof of delivery; only the
  backend seeing the call is.
- Never infer a turn's failure from assistant prose.

## Related

- [2026-12-07 Antigravity review](../../reports/2026-12-07-antigravity-review.md),
  the source of tasks 2, 3 and 5's acceptance cases
- Additional improvements from the review:
  [8355](8355-antigravity-per-model-thinking-levels.md) (per-model thinking
  levels), 8361 (retired; skills discovery, now in
  [agent-engines.md](../../architecture/agent-engines.md#antigravity-skills-on-the-skills-page)),
  [8366](8366-antigravity-account-quota.md) (account quota),
  [8368](8368-antigravity-pdf-attachments.md) (PDF attachments),
  [8372](8372-antigravity-remote-sign-in.md) (remote sign-in)
- [0005](0005-mid-turn-steer-and-interrupt.md), steer and interrupt across
  providers
- [8313](8313-provider-replay-recorded-corpus.md), the replay corpus the
  recordings go to
- [Agent engines: Antigravity](../../architecture/agent-engines.md#antigravity)
- [Upgrading Antigravity](../../development/upgrade-agents.md#antigravity-acp)
- [Manual test checklist](../manual-test/7568-manual-test-checklist.md)
- Efficiency item [1003](../../../plans/efficiency/1003-bridges-small-fixes.md)
  (2026-12-06): Antigravity's `GET /global/models` now reuses its last list for
  30 s, ended early by a recorded sign-in change (B-9), and its
  `session_message_chunk` and `compaction_summary_chunk` appends are linear
  (B-8). A signed-in run (task 1) should notice if a sign-out leaves a stale
  model list for up to 30 s.
