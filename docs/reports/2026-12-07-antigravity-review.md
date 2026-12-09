# Antigravity engineering review: the shared ACP bridge compared with another ACP client

Date: 2026-12-07. Reviewed Orkestrator at `main` `1ab38cc` and another
open-source ACP client of agy. Recorded in the repository on 2026-12-08 (`main` at
`c9a58b95e`); the Orkestrator paths cited below were checked again there.

Work items: changes 1 to 3 are built by their own pipelines; items 4 to 6
are tasks 2, 3 and 5 of
[to-do 8320](../todo/agent-engines/8320-antigravity-live-qualification.md);
the additional improvements are to-dos
[8355](../todo/agent-engines/8355-antigravity-per-model-thinking-levels.md),
8361 (retired; built, see
[agent-engines.md](../architecture/agent-engines.md#antigravity-skills-on-the-skills-page)),
[8366](../todo/agent-engines/8366-antigravity-account-quota.md),
[8368](../todo/agent-engines/8368-antigravity-pdf-attachments.md) and
[8372](../todo/agent-engines/8372-antigravity-remote-sign-in.md). The
[tracking table](#where-each-item-is-tracked) maps every item to its home.

## Contents

- [Recommendation](#recommendation)
- [Scope, method and sources](#scope-method-and-sources)
- [Existing coverage to keep](#existing-coverage-to-keep)
- [Changes that fit the current design now](#changes-that-fit-the-current-design-now)
- [The signed-in milestone](#the-signed-in-milestone)
- [Additional improvements](#additional-improvements)
- [Implementation order](#implementation-order)
- [Where each item is tracked](#where-each-item-is-tracked)
- [Sources](#sources)

## Recommendation

**Keep the shared ACP bridge.** Antigravity (`agy acp`) runs on the same ACP
bridge as Grok, with a separate bridge process per environment
([agent-engines.md, Antigravity](../architecture/agent-engines.md#antigravity)).
Nothing in the comparison with the other client argues for a bridge of its own: the
gaps found are in how particular agy messages are interpreted, not in the
transport, process model or session surface.

Three changes fit the current design immediately:

1. show failed shell commands accurately;
2. render Antigravity's native question forms;
3. turn its checklist tool into Orkestrator plan updates.

The next engineering milestone is a **signed-in run** that proves tool
delivery, turn completion and steering on the pinned runtime (items 4 to 6).

## Scope, method and sources

- **Orkestrator** at `1ab38cc`, with agy pinned at 1.5.23. Orkestrator
  records a real signed-out agy 1.5.23 handshake against ACP SDK 2.12.1.
- **Another open-source ACP client of agy**, read for how it drives the
  same agent: its tool relay, its profile-server readiness wait, its keyring
  read for sign-in state, and its message handling.
- **Probes covered local behaviour only.** No signed-in agy was available, so
  every signed-in case in this report is a **proposed acceptance test**, not
  an observation. No source code from the other client is copied into this
  repository.

## Existing coverage to keep

These already work in the shared bridge and should stay there:

- client identification to agy (`clientInfo` carries the real Orkestrator
  version);
- native diff-producing edits (the bridge withholds `fs/writeTextFile` and
  `terminal/*` from Antigravity, `ACP_CLIENT_METHOD_CEILINGS` in
  `bridges/acp-bridge/src/acp-policy.ts`, so agy keeps its own diff edits);
- older option questions routed separately from approval policy
  (`parkAntigravityQuestion` in `bridges/acp-bridge/src/acp-session.ts`);
- per-hunk approval diffs for a multi-edit `edit_file`;
- resume with the retained transcript (`session/resume`, nothing replayed);
- history load for an empty transcript (`session/load`);
- whole-conversation fork (standard `session/fork`, refused at any message
  before the latest turn).

## Changes that fit the current design now

These three are being built separately by two parallel pipelines and are not
part of to-do 8320.

### 1. Show the actual shell result

**Change.** A completed `execute` tool call carries the command's exit code;
show a non-zero exit as a failed command on its card.

**Acceptance.**

- A command that exits non-zero shows as failed, with its exit code, on the
  tool card.
- The failure is card-only: the turn itself still completes normally, and the
  transcript, activity indicator and journal do not report a failed turn.
- A command that exits zero is unchanged.

### 2. Support the question schema agy emits

**Change.** Render the forms agy actually sends: a labelled `oneOf` single
choice, an array multi-select, and a free-text `qN_other` field beside a
choice.

**Acceptance.**

- Each form kind renders as its card and the answer reaches agy with the
  question and option IDs preserved exactly.
- Questions are ordered numerically (`q2` before `q10`), not as strings.
- Stop and expiry settle the question (declined), never leave it parked.

### 3. Populate the plan card from native `update_steps`

**Change.** agy's checklist tool (`Run update_steps`) becomes Orkestrator's
existing plan card.

**Acceptance.**

- Steps are read from `rawInput.steps`; `done` maps to `completed`.
- An update whose tail names steps by ID only keeps the text those steps
  already had.

## The signed-in milestone

Items 4 to 6 need a signed-in agy and are tracked in
[8320](../todo/agent-engines/8320-antigravity-live-qualification.md) (tasks
3 and 5, with the proxy-call capture in task 2). Their runs are items in the
[manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md).

### 4. Exercise a real Orkestrator tool on the first prompt

**Problem.** agy advertises `mcpCapabilities.http` only with
`--process-per-session`, and Orkestrator passes each tab's HTTP MCP
connection on `session/new` and `session/resume`. Whether the tools then
reach the model, under the right tab's grant, is unproved. A server listed in
the handshake or in the tool list is **not** proof of invocation.

**Acceptance.**

- Two disposable tabs with different grants each call an allowed tool on the
  **first** prompt. Verify at the backend: the tool result, and the tab the
  call originated from.
- Resume one tab with a rotated grant and repeat: the call succeeds under the
  new grant, and the old grant is refused.
- In a purpose-built workflow qualification run, submit one valid result to
  the active attempt, and verify a stale attempt cannot receive it.
- Test artifact delivery separately from mail and workflow tools.
- Capture the signed-in wire shape of agy's proxy call (`ServerName`,
  `ToolName`, `Arguments`). If it is present, extract the qualified identity
  and apply the existing attempt-key and grant checks to it.

**Fallbacks, only if the test shows the matching failure.** The other client's
`tool_search`/`tool_call` design (one relay tool that looks up and invokes
the real one), and its five-second profile-server readiness wait before the
first prompt. Neither is adopted pre-emptively.

### 5. Separate prompt completion, provider failure and background work

**Problem.** A turn can end, fail at the provider, wait on a person, or
leave work running. Unless each has its own rule, a provider failure that agy
reports as an ordinary `end_turn` reads as success, and a turn with work
still running can read as finished.

**Design.**

- Give a pending human decision, an active background command and a finished
  turn their own completion rules.
- Prefer ACP signals (`stopReason`, tool-call status, sub-agent updates).
- Where the pin hides an error (a provider failure reported as `end_turn`),
  look it up in agy's native SQLite history: read-only, scoped to the
  session, only rows since the prompt began, isolated from the bridge's own
  state, and tolerant of a missing, rotated or unfamiliar file (no lookup
  result means no failure claimed).
- Never infer a failure from assistant prose.

**Acceptance.** Each of these cases, with transcript, activity indicator,
dispatch journal and workflow completion agreeing:

- a normal short turn;
- a command that outlives its prompt;
- a late approval;
- a user waiting beyond five minutes on a question (the bridge's
  interaction deadline);
- user Stop;
- a provider error masked by `end_turn`;
- an ordinary assistant message that quotes the same error text (not a
  failure).

Child completion, idle and reactivation are tested separately: agy 1.5.23
may report sub-agents through native `invoke_subagent` or swarm tool shapes
rather than standard ACP `subagent_update`s.

### 6. Mid-turn steering distinct from Stop

**Design.** On agy 1.5.0 or later (read from the handshake's
`agentInfo.version`), send a second `session/prompt` into the active turn
instead of sending `session/cancel` first. Keep today's queue as the fallback
when support is uncertain. Enable Antigravity's steer capability only when
both the bridge and the UI pass.

**Acceptance.**

- With a slow command running and a child active, steer: the child survives,
  the steer is delivered once, and replies attach to the right user message.
- Race a steer with the prompt ending: the steer is delivered once, either
  into the turn or as the next turn, never lost and never twice.
- Stop still cancels the turn.

## Additional improvements

| Improvement | Proposal | To-do |
| --- | --- | --- |
| Per-model thinking levels | Antigravity's composer shows thinking levels for the selected model only (`composerFromConfigOptions` in `bridges/acp-bridge/src/session-config.ts`). Probe each model's `thought_level` options lazily in a disposable catalogue session. | [8355](../todo/agent-engines/8355-antigravity-per-model-thinking-levels.md) |
| Skills discovery | Read-only discovery of agy's skills: `.gemini/skills`, `.agents/skills` and `.agent/skills`, plus agy's global configuration. Antigravity is not in `AGENT_SKILL_PROVIDERS` (`apps/backend/src/core/agent-skills.ts`). | 8361 (retired): built from the pinned binary's own roots, `~/.gemini/config/skills` and `~/.agents/skills` ([agent-engines.md](../architecture/agent-engines.md#antigravity-skills-on-the-skills-page)) |
| Account quota | Read `agy usage --json` in the backend's sign-in context and show it with the other providers' usage. | [8366](../todo/agent-engines/8366-antigravity-account-quota.md) |
| Attachments | Attachments beyond images and UTF-8 text, PDF first. agy advertises `promptCapabilities.embeddedContext`; the bridge sends files as text resources only (`bridges/acp-bridge/src/prompt-attachments.ts`). | [8368](../todo/agent-engines/8368-antigravity-pdf-attachments.md) |
| Remote sign-in | Backend-scoped sign-in for SSH-backed environments: the sign-in terminal opens only in a local environment of the machine whose backend runs it (`apps/backend/src/core/agent-sign-ins.ts`), and agy's login needs a browser. | [8372](../todo/agent-engines/8372-antigravity-remote-sign-in.md) |

## Implementation order

1. **Land normalization** for command status, question forms and the
   checklist (changes 1 to 3). In progress in two parallel pipelines.
2. **Extend the signed-in checklist for 1.5.23** with the first-turn tool
   call, rotated grants, workflow-result submission, late work, and steer
   versus Stop. Save scrubbed recordings of the runs in the replay corpus
   ([8313](../todo/agent-engines/8313-provider-replay-recorded-corpus.md)).
3. **Implement the gaps those recordings show**, and qualify workflow-result
   delivery and reconnect before admitting the provider to pipelines or Multi
   Review.

The additional improvements follow; 8361 (skills) and 8368 (PDF, bridge
part) can be built before the signed-in run.

## Where each item is tracked

| Item | Where |
| --- | --- |
| 1. Shell result | Parallel pipeline: "Antigravity: show failed shell commands and turn native update_steps into plan updates" |
| 2. Question schema | Parallel pipeline: "Antigravity: support the question forms agy emits (labelled single/multi choice and Other)" |
| 3. Plan card from `update_steps` | Parallel pipeline: the same as item 1 |
| 4. First-prompt tool delivery | [8320](../todo/agent-engines/8320-antigravity-live-qualification.md) task 3; proxy-call capture in task 2 |
| 5. Completion, provider failure, background work | 8320 task 5 (part B) |
| 6. Steering distinct from Stop | 8320 task 5 (part C) |
| Per-model thinking levels | [8355](../todo/agent-engines/8355-antigravity-per-model-thinking-levels.md) |
| Skills discovery | 8361 (retired): built, see [agent-engines.md](../architecture/agent-engines.md#antigravity-skills-on-the-skills-page) |
| Account quota | [8366](../todo/agent-engines/8366-antigravity-account-quota.md) |
| Attachments (PDF first) | [8368](../todo/agent-engines/8368-antigravity-pdf-attachments.md) |
| Remote sign-in | [8372](../todo/agent-engines/8372-antigravity-remote-sign-in.md) |

## Sources

- Another open-source ACP client of agy: its integration (tool relay
  through `tool_search`/`tool_call`, a five-second profile-server readiness
  wait, reading the sign-in from the OS keyring).
- Orkestrator at `1ab38cc`:
  - [agent-engines.md, Antigravity](../architecture/agent-engines.md#antigravity)
    (launch, handshake and sign-in, sessions, questions, fork, gates);
  - `bridges/acp-bridge/src/acp-policy.ts` (`ACP_CLIENT_METHOD_CEILINGS`);
  - `bridges/acp-bridge/src/acp-session.ts` (`parkAntigravityQuestion`);
  - `bridges/acp-bridge/src/session-config.ts` (`thought_level`, models);
  - `bridges/acp-bridge/src/prompt-attachments.ts` (image and text
    attachments);
  - `bridges/acp-bridge/src/antigravity-acp.test.ts` (the recorded
    `initialize` capabilities: `promptCapabilities` image and
    `embeddedContext`, `mcpCapabilities.http`);
  - `apps/backend/src/core/agent-sign-ins.ts` (sign-in terminal);
  - `apps/backend/src/core/agent-skills.ts` (skills discovery roots);
  - `bridges/acp-bridge/src/acp-question-timeout.ts` (names the bridge's
    five-minute `InteractionDeadline`).
- Earlier Antigravity work: [8320](../todo/agent-engines/8320-antigravity-live-qualification.md),
  [0005](../todo/agent-engines/0005-mid-turn-steer-and-interrupt.md) (steer
  across providers).
