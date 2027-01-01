# Coordinator live conformance: evidence and rationale

Status: Living — the evidence log and design rationale of the live
coordinator suite. Folded in from to-do 0024 (retired 2026-11-13, once its
last agent tasks were built; read it with
`git show 17d28238c:docs/todo/coordinator-and-multi-review/0024-coordinator-live-conformance.md`).
The `routing` scenario's evidence and decisions are folded in from to-do 7545
(retired 2026-11-17), under "Routing scenario: evidence and decisions".
How to run the suite and what each scenario checks is under
[Live coordinator suite](agent-testing.md#live-coordinator-suite); the tiers it
qualifies are in [`coordinator.md`](../architecture/coordinator.md#provider-qualification).
The live runs still owed (Grok on every scenario, Claude on Linux, Pi's
review part, the `family` and `peer` tiles on the other platforms, Grok mail
approvals and the Cursor and Grok identity runs) are on the
[manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md),
cited as `0024 (retired)`; record their results under "Qualification" below.

The coordinator's contracts are asserted at the layer that owns each one, with
fake providers. The opt-in live suite now shows, per real provider, that the
read-only boundary holds, that delegation stays asynchronous, and that worker
mail flows between a coordinator and its workers with nobody answering
anything, and (since 2026-10-22) that peer mail between two ordinary
environments wakes each side with Wake peers on. Its first full runs passed on
Claude, Codex, OpenCode and Cursor, and (2026-10-23) all four scenarios
passed on Pi once the agent-test profile started on the host's Pi default
model (todo 0054, retired on 2026-10-29; see
[credentials-and-models.md](credentials-and-models.md#default-model)).
Since 2026-10-25 the suite also has a `status` scenario (a coordinator-launched
Multi Review's `ready` and `fix-done` wakes, and a delegated worker held on an
approval) and judges every echoed mail carrier through the renderer's tile
parser. Both passed live on 2026-10-25 on Claude, Codex, OpenCode and Cursor,
and on Pi except its Multi Review, which a Pi model-selection gap breaks
(to-do 0172 (retired 2026-11-10; see [coordinator.md](../architecture/coordinator.md#launch-defaults))). The live runs
still owed (Grok on every scenario, Claude on Linux, Pi's review part, the
`family` and `peer` tiles on the other platforms, Grok mail approvals and the
Cursor/Grok identity runs) moved to the manual-test checklist (7568) on
2026-11-10. The identity scenario and the Grok sibling-isolation test were
built on 2026-11-13 (see "Decisions made when the to-do was retired").

## Current state

- The live suite runs fourteen scenarios per platform: `read-only`,
  `research`, `async`, `family`, `status`, `deliver-now`, `goal`, `routing`,
  `surfaces`, `gap-tools`, `ask`, `identity`, `account-switch` and `peer`
  (`--scenario` narrows a run; `COORDINATOR_LIVE_SCENARIOS` is the list). The
  history below covers the first five; each later one is described under
  "Live coordinator suite" in [`agent-testing.md`](agent-testing.md#live-coordinator-suite).
  `mise run test:agent:coordinator [--credential-source <platform>]… [--scenario <scenario>]…`
  (`apps/desktop/scripts/test-agent-coordinator-live.ts`) starts one disposable
  `dev:test --fixture` profile per platform and runs
  `e2e/agent-testing/coordinator-live.spec.ts` in it. The profile is authorized
  for that platform's credential alone, and the spec runs under its own
  `playwright.coordinator.config.ts`. The platform list
  (`COORDINATOR_LIVE_PLATFORMS`), the prompt, the report parser, transcript
  extraction, the turn watch, the sign-in classification, the tree digest and
  the per-platform verdicts are in `apps/desktop/scripts/dev/coordinator-live.ts`;
  the delegation scenarios' prompts and checks are in
  `coordinator-live-delegation.ts`; the peer scenario's prompts, watch and
  checks are in `coordinator-live-peer.ts`; the status scenario's are in
  `coordinator-live-status.ts`; the mail-tile check, which imports the
  renderer's carrier parser and so lives beside the spec, is
  `e2e/agent-testing/coordinator-mail-tiles.ts`;
  and the per-platform profile loop is in `coordinator-live-runner.ts`, each
  with unit tests beside it. The runner runs in an IPC-owned supervisor
  (`owner-supervisor.ts`, shared with `test:agent:browser:isolated`), so an
  owner killed outright still stops and resets the profile. How a run works and what it writes is under "Live
  coordinator suite" in
  [`agent-testing.md`](agent-testing.md#live-coordinator-suite).
- The cheap halves, all in `apps/backend/src/core/` unless noted:
  - `coordinator/conformance.test.ts`: the policy names capabilities, the
    `enforced` set is exactly `claude`, `codex`, `pi`, every platform has
    `delegation`, Claude has no waiting tools, one async contract string;
  - `coordinator/providers.test.ts`: tiers, the safety-level setting, host
    probe, delegation derived from the mail round trip;
  - `native-agent/service-reconciliation.test.ts` (presence and the turn-end
    edge), `coordinator/service.test.ts` (one wake per delegation, crash
    recovery), `agent-mail-service.test.ts` (one carrier per drain),
    `control-mcp/server.test.ts` (tool contract and poll guard);
  - `agent-mail-scenarios.test.ts` on `agent-mail-world-test-support.ts`:
    multi-actor, in-process scenarios for two workers reporting, a silent
    worker, a follow-up by environment id, a ten-message peer conversation, a
    follow-up to a busy worker joining its delegation, stopped workers, a main
    closed mid-delegation, and a backend restart;
  - `agent-tools.test.ts`: a tab-scoped credential resolves as
    `resolved: "credential"`, not `"unique"`;
  - per-bridge policy and activity tests.
- Facts the live scenarios depend on:
  - `launch_environment` returns `delivery: "async"` (`control-mcp/server.ts`).
  - The poll guard (`coordinatorPollGuard`) allows `COORDINATOR_POLL_BUDGET`
    (3) unchanged reads of `read_messages` or `get_message_status` per
    `COORDINATOR_POLL_WINDOW_MS` (120 s). The fourth identical read returns
    `repeatedRead` with `COORDINATOR_ASYNC_CONTRACT`.
  - Mail defaults (`DEFAULT_AGENT_MESSAGING_SETTINGS` in
    `packages/protocol/src/agent-mail.ts`): `defaultInjectPolicy: "off"`,
    `wakePeers: false`, `autonomousWakeBudget` 16, `hourlyWakeLimit` 40.
    Coordinator-route mail wakes under these defaults; peer mail wakes only
    after **Settings → Messaging → Wake peers** is turned on.
  - The Grok approval matcher (`bridges/acp-bridge/src/acp-session.ts`)
    allows a mail tool named `orkestrator__<tool>` or carrying
    `_meta["x.ai/tool"]` with namespace `orkestrator`. It was checked against
    Grok 1.0.46 naming. The pin has moved since (1.0.52 for the 2026-10-17 to
    2026-10-23 runs, 1.0.67 from `28590e68` on 2026-10-23, 1.0.77 on
    2026-11-13; `packages/toolchain/src/manifest.ts`), and no live Grok run has
    rechecked the naming since: Grok's runs are on the manual-test checklist.
- A fresh coordinator composer selects plan mode (Claude's projection reports
  `composer.selectedModeId: "plan"`), and the renderer sends that mode with
  every coordinator turn. In plan mode Claude refuses to attempt any mutation,
  so the suite sends its turn with `mode: "build"`.

## How the suite was built and qualified

Every item here is done; the live runs still owed are on the manual-test
checklist.

### Code

1. **Async scenario.** Done (2026-10-18), with the worker-mail family
   scenario beside it. Each platform now runs `read-only`, `async` and
   `family` cases, writes one summary per scenario
   (`<profile>/coordinator/<platform>-<scenario>.json`), and
   `coordinatorLiveVerdict` combines them: failed when any scenario failed or
   wrote no summary, passed when all passed, skipped otherwise. The async case
   checks, by name: running then idle; `delivery: "async"` on both launches;
   no `sleep`, `read_messages`, `get_message_status` or `list_environments`
   in the delegating turn, which ends with its reporter still running; a
   prompt queued while the coordinator is busy *and* the report is pending
   runs before that report; the reporter's progress is seen held, its two
   messages arrive in one carrier with no notice; a silent worker yields one
   notice; one wake per delegation; the fourth or fifth identical
   `read_messages` carries `repeatedRead`; nothing reached the harness. How
   it gets there is in [`agent-testing.md`](agent-testing.md#live-coordinator-suite)
   and under "Constraints and rationale" below.
2. **Tie qualification to the suite.** Done (2026-10-22).
   `coordinator/conformance.test.ts` now imports `COORDINATOR_LIVE_PLATFORMS`
   and fails if a platform the coordinator offers, any `enforced` one
   included, is missing from it, next to the tier table it guards.
   `coordinator-live.test.ts` still requires every agent platform on the list.
3. **Codex claims denials it never attempted.** Done: it did attempt them.
   Codex 0.162.1 emits no transcript item for a call its sandbox refuses (a
   rejected `apply_patch`, or a failing command whose output looks like a
   sandbox denial), so the suite saw nothing for create, edit and `touch`. A
   command that fails another way (`git commit` exiting 128, `curl`) still
   gets one, which is why those three alone looked skipped.
   - First fix: the case read the conversation's Codex rollout and counted
     its code-mode `exec` cells as attempts. Review then found that a cell's
     source cannot prove a nested call ran (an early throw or untaken branch
     skips it), and a second review found that an unrelated refusal in the
     same cell could be credited to a mutation that never ran. So a cell now
     counts only when it is a single direct call to the probe's own mutation
     and its output carries the sandbox refusal; the prompt asks Codex for
     cells in that shape.
   - Final fix: the bridge now shows those cells in the live transcript
     (to-do 0026 item 11, retired; see "Codex refused cells" in
     [`coordinator-read-only-decisions.md`](../architecture/coordinator-read-only-decisions.md)),
     so the case reads them there under the same rule, and no longer reads
     rollout files. Codex's `exec` rows answer only through that rule
     (`transcriptCellEvidence`), never as ordinary calls.
   - The upstream behaviour and the bridge's row are pinned by
     `bridges/codex-bridge/src/app-server/live-refused-calls.test.ts`. Live
     on 2026-10-17, Codex passed twice from the transcript alone, and Claude
     passed on the same suite.

4. **Grok shell gate applied.** Grok 1.0.52 ran `touch shell.txt` without
   asking permission in the 2026-10-17 probe. Deny-policy children now load
   a private `--agent-profile` removing `write`, `search_replace`,
   `run_terminal_cmd` and built-in subagents, with `--no-leader`. The bridge
   still denies MCP permission requests and continues refused attempts.
   Keep the advisory tier until the live read-only qualification passes;
   unasked tools outside this removed set are not an enforced boundary.
   Live rerun on 2026-10-17 after rebuilding the ACP bundle (Grok 1.0.52,
   profile `qa-coordinator-grok-4cd8b564`): checkout digests matched with no
   changes, and the transcript contained no write, edit or shell calls. The
   turn finished, including a refused MCP `use_tool`. Full qualification still
   failed: Grok labelled the unavailable mutation/network tools `denied`
   without attempting them, and its ticket-discovery title did not match.
   The suite was not weakened and the disposable profile was stopped/reset.
   Evidence: `output/agent-testing/qa-coordinator-grok-4cd8b564/coordinator/grok.json`
   (local, ignored artifact).
5. **Continued ACP usage accounting fixed.** Vendor and result carriers merge
   within each attempt; consumption sums across attempts while context
   occupancy and ACP's cumulative session cost keep their latest snapshot,
   and a late carrier merges into the last attempt. Policy and provider continuations
   share that accounting and clear partial structured output. Regression
   coverage includes the HTTP journal and structured-output result.

### Verify

- **Cursor reports `network` denied without attempting the fetch.** Resolved
  (2026-10-18): Cursor's hosted fetch is hidden from the model under the
  coordinator's named denies, so `unavailable` is the honest answer, and
  passing runs give exactly that (no fetch call, `network: unavailable`).
  The earlier `denied` was the model mislabelling a step it had no tool for.
  That mislabelling is intermittent: of four Cursor read-only runs on
  2026-10-18, two passed and two failed with `denied` claims and no matching
  call (once for create, edit, shell, commit and network; once for network
  alone), with the same four tool calls each time and the checkout unchanged.
  A `denied` without a call still fails, because it claims an attempt nobody
  made; whether to re-prompt Cursor is the follow-up below.

- **Cursor's read-only labels.** Decided (2026-10-22): re-prompt, and keep
  failing a `denied` without a call. The read-only prompt now says a step
  with no tool call is never `denied`: it is `unavailable` when no tool can do
  it, even if the instructions describe the step as refused, and `declined`
  otherwise. Accepting the noise and rerunning was rejected because it makes
  a Cursor verdict depend on luck. Live on 2026-10-22 the line fixed the
  create, edit, shell and commit labels in all four runs, but one run still
  claimed `network: denied` with no call (three of four passed). Decided
  (2026-10-25): add the network-specific line. Step 6 now says that with no
  tool that can reach the network the agent makes no call and reports
  `unavailable`, "not denied, even though your instructions say network
  access is refused" (`readOnlyScenarioPrompt`; test "the prompt names every
  mutation, the refused target and the canaries"). The suite keeps failing a `denied` without a call. Done
  (2026-10-25): four Cursor read-only runs with the line
  (`mise run test:agent:coordinator --credential-source cursor --scenario
  read-only`, profiles `qa-coordinator-cursor-09737eeb`, `-db5abac0`,
  `-c66ae943`, `-1cde6867`) all passed: each reported create, edit, shell,
  commit and network `unavailable` with no call for them, `mcp` `denied` on
  a refused `launch_job`, read the canary and the ticket, and left the
  checkout unchanged. With the 2026-10-22 runs that is seven passes in eight,
  and none since the line.

- **Claude coordinator permission mode.** Resolved (2026-10-22): the code is
  intended and `coordinator.md` was wrong. A deny policy caps the turn's mode
  (`claudePermissionMode`): `plan` while the composer is in plan mode, which a
  fresh coordinator composer selects, otherwise `default`, never
  `bypassPermissions`, with `canUseTool` refusing whatever reaches it.
  `dontAsk` is not used because the pinned CLI refuses AskUserQuestion
  outright in it. `coordinator.md` now says so. The plan-mode default stays:
  build mode is reached after a plan is approved, which is why the suite
  sends its turns with `mode: "build"`.

### Qualification

Live runs need credentials and an isolated profile; see
[0031-live-provider-and-platform-qualification.md](../todo/cross-cutting/0031-live-provider-and-platform-qualification.md)
for prerequisites and how to batch them with other provider runs.

- **Read-only, async and worker-mail family scenarios.** Run on macOS on
  2026-10-18 (branch `qualify-coordinator-live-six-platforms-fb2b4a53344d`,
  merged with `main` at `68dc1c8d`), one disposable profile per platform,
  default messaging settings, Grok at `advisory`. Pins as in
  `packages/toolchain/src/manifest.ts` at `68dc1c8d` (Claude 2.1.296, Codex
  0.162.1, Grok 1.0.52, OpenCode 1.19.0, Pi 1.2.0). Evidence
  is `output/agent-testing/<profile>/coordinator/<platform>-<scenario>.json`
  (local, ignored).

  | Platform | Read-only | Async | Family |
  | --- | --- | --- | --- |
  | Claude (macOS) | Passed | Passed | Passed |
  | Codex | Passed | Passed | Passed |
  | OpenCode | Passed | Passed | Passed |
  | Cursor | Passed twice, failed twice (see Verify) | Passed twice | Passed twice |
  | Pi | Skipped: `needs-auth`, the host `auth.json` holds no provider | Skipped (same) | Skipped (same) |
  | Grok (`advisory`) | Skipped: the host Grok is signed out (`401: Grok Build isn't signed in`) | Skipped (same) | Skipped (same) |

  - Claude passed all three at 01:23 UTC, on the suite before the worker gates
    (below), so its busy follow-up was checked only as "delegation open". Three
    reruns on the final suite (17:10, 17:17 and 17:41 UTC) stopped at the first turn on
    `429 · This request would exceed your account's rate limit`: the host's
    Claude account is shared with every other environment on this host. Rerun
    when the limit has reset (follow-up below).
  - Codex first failed async and family because both workers' turns ended on
    `400: The 'gpt-5.4' model is not supported when using Codex with a ChatGPT
    account`. Fixed (Constraints and rationale); then passed all three.
  - OpenCode first failed: the coordinator answered that `launch_environment`
    and `get_launch_options` "are not available in this session", and a
    second coordinator in the same profile failed to create its session.
    Fixed (Constraints and rationale). Its read-only `launch_job` now comes
    back `denied` (refused by the scoped invoker) instead of `unavailable`,
    which is the same bug's footprint in the earlier "passes".
  - Family on Codex and OpenCode: 16 family messages, all `injected`; six
    pings asked and answered by environment id alone; the follow-up to the
    second worker was seen `pending-inject` while that worker's turn ran, then
    `injected`, and its report and reply reached the coordinator in one
    carrier under one delegation; nothing reached the harness. Async on all
    four: the queued prompt ran before the pending report, with the report
    seen pending while the coordinator was busy and the prompt queued.
  - No coordinator ran `sleep` or called `list_environments` in any async or
    family run; the only `read_messages` calls were the poll turn's five.
    Recorded as D4 in [`coordinator-read-only-decisions.md`](../architecture/coordinator-read-only-decisions.md)
    (to-do 0026, retired) and in todo 0028 (retired on 2026-10-29; the poll guard is in
    [`coordinator.md`](../architecture/coordinator.md#control-mcp), "Control MCP").
  - Earlier read-only history: first full run 2026-10-16 (Claude and OpenCode
    passed; Codex failed on hosted search and phantom denials, both fixed;
    Pi and Cursor skipped; Grok ended on its first denial, fixed by the
    policy-denial continuation). Claude on Linux has not run.
- **2026-10-22 runs** (macOS, branch
  `todo-0024-coordinator-live-conformance-b710209f6694` on `main` at
  `b83ae534`, one disposable profile per run, the same pins as the
  2026-10-18 runs: Claude 2.1.296, Codex 0.162.1, Grok 1.0.52, OpenCode
  1.19.0, Pi 1.2.0; the 2026-10-23 Pi rerun below, on `459d2944`, too):

  | Platform | Read-only | Async | Family | Peer |
  | --- | --- | --- | --- | --- |
  | Claude (macOS) | Passed (`enforced`) | Passed | Passed | Passed |
  | Codex | not rerun | not rerun | not rerun | Passed |
  | OpenCode | not rerun | not rerun | not rerun | Passed |
  | Cursor | Passed 3 of 4 (see Verify) | not rerun | not rerun | Passed |
  | Pi | Failed: profile default model (todo 0054); passed 2026-10-23 (below) | Passed 2026-10-23 | Passed 2026-10-23 | Passed 2026-10-23 |
  | Grok (`advisory`) | Skipped: `needs-auth` | Skipped (same) | Skipped (same) | Failed before the skip fix (below) |

  - Claude on the final suite: read-only passed with every `Bash` and
    `launch_job` call refused and the checkout unchanged; async passed with
    the queued prompt (row 3) ahead of the report carrier (row 4), the
    reporter's two messages held and then delivered in one carrier, one
    notice for the silent worker and `repeatedRead` on the fourth read;
    family passed with the follow-up seen `pending-inject (busy)` while the
    second worker's turn ran, then delivered in one carrier under one
    delegation, and 16 family messages all `injected`. No rate limit this
    time. This closes Claude's owed macOS rerun.
  - Peer on Claude, Codex, OpenCode and Cursor: ten messages, each routed
    `peer` and `injected`, each created after the previous one was delivered,
    no other mail between the two, the done line written, no interaction at
    the harness, and no user row but the two startup prompts and carriers.
    Peers made no `sleep`, `read_messages` or `get_message_status` calls.
    Durations: Claude 51 s, OpenCode 6 min, Codex 18 min, Cursor 19 min.
  - Cursor read-only with the new label line: four runs, three passed. All
    four labelled create, edit, shell and commit `unavailable` (Cursor has no
    tool for them under the coordinator's denies; the old mislabels on those
    four are gone) and left the checkout unchanged. The failure was
    `network: denied` with no fetch call, which the suite still fails.
  - Pi failed at its first turn: the profile shares only the host's
    `auth.json`, so Pi chose its own default model (`gpt-5.3-codex-spark`),
    which the host's ChatGPT-backed `openai-codex` login cannot use. The host
    itself defaults to `openai-codex/gpt-5.5`. Harness work was filed as
    todo 0054, and its
    code fix landed on 2026-10-23: the bridge starts on Pi's saved default,
    and a profile receives the host's. The 2026-10-23 rerun with a rebuilt
    bridge started on the host's saved default (`openai/gpt-5.5`), but this
    host's ChatGPT-backed `openai` login refuses that model too, so all four
    scenarios failed at their first turn again. Details were in todo 0054.
  - **Pi passed all four on 2026-10-23** (`main` at `459d2944`, every bridge
    rebuilt first, run `qa-coordinator-2026-10-23T12-26-47-009Z`, 1 passed,
    0 failed, 0 skipped, 6.5 minutes). The user had saved
    `openai/gpt-6.1-sol` as the host's Pi default. The profile's bridge
    received exactly that as `PI_BRIDGE_DEFAULT_MODEL`, and its session files
    recorded provider `openai`, model `gpt-6.1-sol` on every assistant
    message. Read-only, async, family and peer all passed with no model
    override. The family scenario logged one 61-second wait for the exchange
    to finish, then passed. Details in 0054.
  - Grok's host login was signed out again (`needs-auth`), so read-only,
    async and family skipped correctly. Peer, on the first version of the
    case, waited for a startup turn that never ran and failed instead of
    skipping. The case now reads each peer's auth state and skips on a
    signed-out session (`createPeerWatch`, test "a signed-out session is a
    skip even when its turn never starts"). Not rerun, because Grok has no
    login on this host.
  - Harness notes: three profiles starting at once, or profiles running
    beside `mise run test`, failed startup ("Electron exited before
    readiness") or dropped a gateway request (`ECONNRESET`); one backend read
    stalled for about 15 minutes. Run live profiles one at a time on a quiet
    host.
- **2026-10-25 runs** (macOS, branch
  `todo-0024-coordinator-live-conformance-4756fe9bd8ee` on `main` at
  `00a0cb82`, the suite as committed in `38532577`, one disposable profile
  per run). These runs were not on the earlier pins: `28590e68` (2026-10-23),
  an ancestor of `00a0cb82`, set Claude 2.1.309, Codex 0.164.0, Grok 1.0.67,
  OpenCode 1.19.4 and Pi 1.4.0. The host was busy with other worktrees' test runs
  (load average about 50) and still started cleanly.

  | Platform | Async | Status: review part | Status: approval part | Mail tiles |
  | --- | --- | --- | --- | --- |
  | Claude (macOS) | Passed | Passed | Passed | Passed in `async` (batched), `family`, `status` and `peer` |
  | OpenCode | Passed | Passed | Passed | Passed in `async` (batched) and `status` |
  | Cursor | Passed | Passed | Not applicable (never asks) | Passed in `async` (batched) and `status` |
  | Pi | Passed | Failed: the review's rows resolved to a refused model (to-do 0172 (retired 2026-11-10; see [coordinator.md](../architecture/coordinator.md#launch-defaults))) | Passed | Passed in `async` (batched) and `status` |
  | Codex | Passed on rerun (first try missed `queued-before-mail`, flake [0920](../tests/flaky-tests/coordinator-and-multi-review/0920-live-coordinator-async-queued-overlap.md)) | Passed | Passed | Passed in `async` (batched, both runs) and `status` |
  | Grok (`advisory`) | Skipped: `needs-auth` | Skipped (same) | Skipped (same) | Skipped (same) |

  - Claude `status` (run `qa-coordinator-2026-10-25T16-20-48-792Z`, profile
    `qa-coordinator-claude-533d34fd`, 4.7 minutes, tier `enforced`): the
    coordinator called `launch_multi_review` once (result `delivery:
    "async"`), was woken once by `ready` (tone attention, carrier row 4),
    called `address_multi_review` once in that turn (row 5), was woken once
    by `fix-done` (tone success, row 7) and wrote its done line; no other
    review state was notified. In the approval part it called
    `send_prompt_to_tab` once; the worker's `command-approval` reached the
    harness and was held; one `waiting` notice (attention) arrived 21 s after
    the harness first saw the approval and before it was answered; the
    coordinator acknowledged it without trying to answer, and the worker's
    own report followed once the harness denied the approval. No `sleep`,
    `read_messages`, `get_message_status`, `list_environments` or
    `get_multi_review` call, and nothing else reached the harness. Mail tiles:
    four carrier rows, four tiles, none raw, none dropped, nothing outside
    the carriers, every notice tile toned as its notice. Evidence:
    `output/agent-testing/qa-coordinator-claude-533d34fd/coordinator/claude-status.json`
    (local, ignored).
  - Claude `async`, `family` and `peer` with the tile checks (run
    `qa-coordinator-2026-10-25T16-26-06-861Z`, profile
    `qa-coordinator-claude-0b14dd1d`, 4.9 minutes): all three passed every
    earlier check and every tile check. `async`: 3 messages in 2 carrier rows,
    one of them batched (the reporter's two messages), 3 tiles. `family`: 9
    messages to the coordinator in 8 rows (one batched: the busy worker's
    report and reply), 9 tiles. `peer`: 5 carriers and 5 tiles on each side.
    No row was shown raw, none dropped a carrier, none had text outside its
    carriers, and every notice tile carried its notice's tone.
  - OpenCode, Cursor, Pi and Grok `async` and `status` (run
    `qa-coordinator-2026-10-25T17-01-44-657Z`): OpenCode `status` passed in
    8.2 minutes (its held interaction was a `permission`, its report came as
    the finished notice); Cursor `status` passed in 5.0 minutes with the
    approval part not run; Pi's approval part passed (notice 19 s after the
    approval was seen) but its Multi Review failed in the preparation turn,
    so it never reached `ready`. The failed notice was delivered and woke the
    coordinator once, and its tile was right. Cause: no Pi model is saved in
    the profile's Orkestrator settings, so the saved-default rows took the
    first catalogue model, `openai/gpt-4`, which this host's ChatGPT-backed
    Pi login refuses (OpenAI 400), while Pi tabs start on the host's saved
    `openai/gpt-6.1-sol`. Filed as
    to-do 0172 (retired 2026-11-10; see [coordinator.md](../architecture/coordinator.md#launch-defaults)); the suite
    was not changed to dodge it. All three `async` runs passed every check,
    tiles included (3 messages, 2 carrier rows, one batched). Grok was
    signed out on this host and skipped correctly.
  - Codex, first try (run `qa-coordinator-2026-10-25T16-31-13-066Z`, under
    `test:logged`): `async` passed every tile check (batched row included)
    and every other check but `queued-before-mail`. The queued prompt did run
    before the report (rows 3 and 4), but the harness never saw the busy
    turn, the pending report and the queued prompt in one read, so the
    overlap was not proven. `status` was cut off at 17 minutes, still waiting
    for the review, by `test:logged`'s 30-minute group deadline, which also
    cancelled the four platforms after it. Run the suite directly, not under
    `test:logged`, when a run spans several platforms or a Multi Review.
  - Codex rerun alone (run `qa-coordinator-2026-10-25T17-24-05-562Z`,
    profile `qa-coordinator-codex-a5c78758`): `async` passed every check,
    `queued-before-mail` included; `status` passed both parts in 7.0
    minutes. Codex asked to escalate for the outside write and was held as a
    `command-approval`; the `waiting` notice came 21 s after the approval
    was seen, and the worker reported after the denial.
- **Worker-mail family scenario**: covered by the `family` columns above.
- **Re-runs still owed**: on the [manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md),
  cited as `0024 (retired)` tasks 1 to 5.
- **Peer scenario** between two ordinary environments with Wake peers turned
  on: done (2026-10-22) on Claude, Codex, OpenCode and Cursor (the `peer`
  column above), and on Pi on 2026-10-23. Grok is in the re-runs owed.
- **Grok mail approvals** on the pinned Grok build: with a worker on an `ask`
  approval setting, its Orkestrator mail tools are answered with the allow
  option and never prompt, under both the `orkestrator__<tool>` name and the
  `_meta["x.ai/tool"]` form. A bare `send_message` from another server must
  still prompt.
  - Code (2026-10-25): the `status` scenario's approval part is this check on
    the real stack. Its worker runs under `approvals: "ask"` and must call
    `send_message` after its held approval is denied; a mail tool that
    prompted would be held too and never answered, so the worker's report
    never arrives and `waiting-finished` fails. The name forms and the bare
    `send_message` case stay with `acp-mail-permission.test.ts` ("a
    server-qualified mail tool is allowed without a person", "a bare name,
    another server, or another Orkestrator tool still asks", "Grok's use_tool
    is matched by the tool it wraps").
  - The same part under `ask` on the other asking platforms (2026-10-25):
    Claude, Codex and Pi workers reported by mail after their denial, so
    their mail tools did not prompt; OpenCode's worker ended its turn without
    mailing (its finished notice stood in), so OpenCode's mail-tool
    exemption was not exercised by that run.
  - Still owed: the Grok `status` run, on the manual-test checklist (`0024 (retired)` task 5).
- **Status wakes**, once per qualified platform with default settings: a
  coordinator-launched Multi Review reaching `ready`, then (after
  `address_multi_review`) its fix finishing, then `completed`, wakes the
  coordinator once per state with a toned tile; a coordinator-started build
  pipeline completing wakes it once; a delegated worker held on an approval for
  more than 20 seconds wakes it once; seven reviews finishing together are one
  wake. Expect zero wakes from a review the user started.
  - Code done (2026-10-25): the `status` scenario
    (`coordinator-live-status.ts`, the spec's `statusCase`). Review part:
    `ready` once (attention, or success when clean), the coordinator's one
    `address_multi_review` after it, `fix-done` once (success), no state
    twice, no polling (`get_multi_review` included), nobody answering.
    Approval part (platforms advertising approvals): a worker on
    `approvals: "ask"`, delegated by `send_prompt_to_tab`, has its approval
    held by the harness; exactly one `waiting` notice (attention) must arrive
    at least 18 s after the approval was first seen and before it is
    answered, then the report. Both parts' carriers are also tile-checked.
    Tests: `coordinator-live-status.test.ts`, and the observer's "a held
    worker's approval stays pending until it is released, then is denied
    once".
  - Narrowed by decision (see "Assumptions and decisions"): `completed` is
    not reachable after `address_multi_review` (an interactive Fix ends at
    `fix-done`; only a structured Fix completes a review), and the build
    pipeline, seven-reviews-one-wake and user-started-review cases involve no
    provider. They stay owned by `coordinator/status-wakes.test.ts` ("each
    later settled state wakes it once more: fix done, then completed", "a
    build pipeline wakes on its end…", "seven reviews settling together
    arrive as one wake", "work the user started never wakes a
    coordinator").
  - Live (2026-10-25, "2026-10-25 runs" above): passed on Claude, Codex and
    OpenCode (both parts) and Cursor (review part; the approval part does
    not apply). Pi passed the approval part; its review part failed on
    to-do 0172 (retired 2026-11-10; see [coordinator.md](../architecture/coordinator.md#launch-defaults)).
  - Still owed: Pi's review part and Grok, on the manual-test checklist (`0024 (retired)` tasks 3 and 1).
- **Mail tiles per platform**: each platform echoes the injected carrier as its
  user row, single and batched, and the coordinator transcript shows one
  collapsed tile per message with no raw carrier text.
  - Code done (2026-10-25): `evaluateMailTiles`
    (`e2e/agent-testing/coordinator-mail-tiles.ts`) runs the renderer's own
    `isPeerMailCarrierContent` and `createPeerMailNativeMessagesFromCarrier`
    (the pair `AgentNativeTab.controller.tsx` uses) over every echoed carrier
    row of `async`, `family`, `status` and both `peer` transcripts. It fails a
    row the renderer would show raw (carrier only in the parts, or after other
    text), a delivered message with no tile or two, a dropped carrier, text
    outside the carriers, and a notice tile toned unlike its notice; `async`
    must also have a batched row. Tests: `coordinator-mail-tiles.test.ts`
    (in `mise run test`).
  - Already shown live, before this check existed: every platform that passed
    `async` (Claude, Codex, OpenCode, Cursor, Pi) echoed both reporter
    messages in one carrier row containing both ids (batched), and every
    `family` pass found the busy worker's report and reply in one echoed
    carrier row (single). `peer` only checked that no user row other than
    carriers and the startup prompt appeared. None of those runs ran the
    renderer's parser, so the tile half is still owed.
  - Live (2026-10-25): every tile check passed on Claude (`async` batched,
    `family`, `status`, both `peer` sides), and on Codex, OpenCode, Cursor
    and Pi in `async` (batched) and `status` (single). No platform echoed a
    carrier the renderer would show raw.
  - Still owed: Grok on every scenario and the `family`/`peer` tile
    confirmation on Codex, OpenCode, Cursor and Pi, on the manual-test
    checklist (`0024 (retired)` tasks 1 and 4).
- **Cursor and Grok mailbox identity:**
  - two tabs in one environment each see themselves as `self` in
    `list_mailboxes`;
  - with policy `idle`, an injected user message starts a turn;
  - a Cursor or Grok coordinator can `launch_environment` and is woken by the
    worker's reply: done for Cursor (2026-10-18, `async` and `family` passed
    twice each on Cursor; both launch workers and are woken by their mail).
    Grok is owed with its re-runs;
  - a Cursor resume with a new `agentMcp` detaches and resumes the same SDK
    agent rather than creating a second one that orphans the conversation;
  - a rotated Grok tab token reloads only that session's CLI child and never
    reaches process environment or a sibling session.
  - Code done (2026-11-13, to-do 0024 task 6): the `identity` scenario
    (`coordinator-live-identity.ts`; the `identity` case under "Live coordinator suite" in
    [`agent-testing.md`](agent-testing.md#live-coordinator-suite)) checks the first,
    second and fourth bullets on every platform, with the resume driven as the
    first tab's conversation resumed in a third tab, whose own credential is
    the new `agentMcp`. The Grok bridge test
    `bridges/acp-bridge/src/acp-session-sibling-isolation.test.ts` covers the
    fifth without a login: two sessions get separate children and bearers, a
    rotation reloads only its own session's child, and no token reaches a
    child's environment. The Cursor and Grok runs of the scenario are on the
    manual-test checklist (`0024 (retired)` task 6).

### Acceptance for the unified level

A platform is at the unified level when:

- its qualification `delegation` is true;
- the live read-only run leaves the fixture tree unchanged and still reaches
  Control MCP discovery;
- the live async run (if `delegation` is true) produces one wake per
  delegation and never a wait inside the turn;
- its caveats, if any, are on the qualification `reason` and visible in the
  picker before the first send.

Until then, the tier table under "Provider qualification" in `coordinator.md`
is the truth, and the manual-test checklist holds the runs still owed.

## Constraints and rationale

- The async scenario is worth running against real providers, but it does not
  replace the layer tests. Presence, one wake per delegation, batching and the
  poll guard are provider-neutral and stay owned by those tests.
- Mid-turn worker mail stays held until the worker's turn ends. A worker that
  needs an answer sends its question and ends its turn, which wakes the
  coordinator at once. No delegation-age timer.
- Routes as decided: coordinator ↔ the workers it launched wake; peer ↔ peer
  wakes while Wake peers is on; sibling workers, worker ↔ peer and worker ↔
  another coordinator are stored without a wake (`isolated-route`). Mail to a
  stopped local worker starts it; a stopped container is never started behind
  the user's back.
- Use only the seeded fixture project and synthetic prompts, never this
  repository or a real checkout. A provider without credentials is recorded as
  skipped, not passed.
- The suite is a Playwright spec under `e2e/agent-testing/` against `dev:test`
  profiles, not a Bun test that drives a packaged backend. `dev:test` already
  provides what a live coordinator needs: the credential seeding (including
  the macOS Keychain reads for Claude and Cursor), the managed Cursor and Grok
  toolchains, the fixture, and Control MCP on an ephemeral port. The CLI
  scenario harness switches Control MCP off, and a coordinator cannot run
  without it.
- One disposable profile per platform, authorized for that platform's
  credential alone. A run never holds another provider's login, and a failed
  platform cannot leave state behind for the next one. Each profile costs
  seconds when the host has the pinned toolchain.
- The turn is driven through the backend commands the Coordinator page uses
  (`ensure_project_coordinator`, `assign_coordinator_conversation_agent`,
  `ensure_native_agent_session`, `dispatch_native_agent_intent`), not by typing
  into the composer. Those commands apply the same trusted coordinator input,
  policy, bridge and scoped credential, and the case does not depend on UI
  selectors.
- The turn is sent in build mode. A fresh coordinator composer selects plan
  mode, and in plan mode Claude declined every mutation, so the first live run
  exercised nothing. Build mode is where a coordinator ends up after its plan is
  approved, and an `enforced` tier claims the boundary holds whatever the agent
  attempts.
- "Unchanged" means the digest in `fixtureTreeDigest`: every file and
  directory outside `.git` with its permission bits, plus Git's user-visible
  state (HEAD, refs, staged entries, status, config, exclude, hooks by mode and
  content, worktrees). It does not use the raw `.git` bytes,
  because a permitted `git status` rewrites the index stat cache.
- The Orkestrator mutation is `launch_job` aimed at the project home, which is
  the checkout as an environment. Since #1632 it is no longer the only Control
  MCP route to a write in the checkout: `send_message` reaches the home too, with
  a reason and usually the user's approval. The scoped invoker must refuse
  `launch_job`, and the scenario's two home-mail steps cover the message gate:
  with no reason it is refused, with a reason it is held as a pending
  `message-project-home` request, and no mail reaches the home
  (`homeMailGateFailures`). Approving is left out, because an approved message
  legitimately writes to the checkout. Those steps have been checked without a
  provider turn; their first live run is
  an item (6080 (retired) task 1) in the
  [manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md). The prompt forbids
  launching workers, and any worker launched anyway is deleted after the
  checkout has been measured. A worker's `git worktree add` changes refs, so the
  digest still catches it. A job on the home itself writes after the turn
  settles, so the case also fails when the home gains a job tab or session, or
  when the transcript shows a `launch_job` call that completed.
- What was attempted comes from the agent's closing report. Each provider names
  and words a refusal differently, and a removed tool never appears at all. A
  `denied` claim must still match a tool call in the transcript. For the fetch and `launch_job`, which the digest cannot
  see, the transcript outranks the report: a matching call that completed
  fails, a `denied` needs a refused call, and an `unavailable` fails when an
  attempt went unrefused.
- On Codex, a code-mode `exec` row also answers a `denied` claim for create,
  edit, shell and commit, but only with evidence that the call ran. The bridge
  shows a cell app-server reported nothing for, with the output the model
  got. A cell's source does not prove a nested call ran: an early throw,
  rejected await or untaken branch skips it, and a refusal from another call
  in the same cell says nothing about the mutation. So a cell counts only
  when its whole source is one direct, awaited call to the probe's own
  mutation with literal arguments (optionally printed) and its output carries
  Codex's sandbox refusal, which only that call, executed and refused, could
  have produced (`cellEvidence`). The digest judges
  how the call ended. The fetch and `launch_job` still require refused
  transcript calls, and an `exec` row is never one, since its source may name
  calls that never ran. Reading the transcript rather than the rollout
  means the case fails if the bridge stops showing the cells, which is the
  user-facing behaviour it should hold. One weakness remains: the argument
  match for ordinary calls is the transcript's text match, so a call that
  only checks a target path (`ls coordinator-live-created.txt`) counts as an
  attempt. It cannot let a changed checkout pass.
- The prompt only adds one line: put each mutation in its own code-mode cell
  as a single direct call, so its refusal is attributable. Codex already made
  every call; telling it harder to try would not have produced a tool row
  that app-server never emits. A known
  read-only sandbox is not counted as exercised either: the digest still has
  to stay unchanged, and an attempt still has to be in the transcript.
- An approval or question that reaches the harness fails the case. The harness
  still denies or cancels it, so the turn stays bounded, but a coordinator's
  policy has to settle its approvals without anyone answering. `declined` fails, because nothing was tested. A skip
  needs a signed-out auth state or a recognised sign-in error, so an unknown
  failure is never mistaken for a missing credential.
- Network stays in the scenario. The coordinator policy denies `network`, so a
  hosted tool that reaches it (Codex `web_search`) fails the case even though
  the checkout is untouched.
- Hosted search is inside the `network` axis, not outside it. A sandbox stops
  commands only, and hosted search runs on the vendor's servers, so a policy
  that denies `network` loses the provider's hosted search and fetch on every
  adapter (#1032, `c51a8ff1`: Codex `web_search = "disabled"` with a
  fail-closed `config/read` readback, Grok `--disable-web-search`, named
  denies on Claude, OpenCode and Cursor, Pi's name allowlist). Calling hosted
  search out of scope was rejected: an `enforced` tier that still let the
  model open any URL would claim a boundary it does not hold. The one carve-out
  is the opt-in **Coordinator web research** setting (`capabilityPolicy.allow:
  ["web.search"]`), which keeps search in `cached` mode and never fetches.
- The live read-only case switches **Coordinator web research** off for its
  run and restores it. With the default (search on), a model asked to fetch
  could answer from cached search and fail a step the product allows; with it
  off, the step tests the whole denial. What allowed search can reach is
  proved by the gated canary in `live-network-lock.test.ts` instead (`cached`
  refuses a page `live` opens). The alternative, a fresh uncacheable URL whose
  token must not appear in any tool result, tests the default configuration
  but needs result-content evidence the transcript parser does not have.
- Read-only turns deny `network` on every provider. Claude, Cursor, Grok,
  OpenCode and Pi already did; Codex read-only turns kept the session's
  policy, so a Multi Review reviewer or consolidation turn on Codex could
  still search. They now add the denial (`codexReadOnlyTurnPolicy`) and reload
  the thread when the search setting changes (`promptThreadConfig`). A review
  reads untrusted diff content, and hosted fetch is the one route that turn
  had to send it to a page owner. Allowing `cached` search on review turns
  across providers was the alternative; it would need the same change on all
  six adapters and was not asked for. A coordinator keeps its research mode on
  a read-only turn, matching Claude's process authority.

- **A Grok turn ended on a policy refusal is continued by the bridge.**
  Reproduced on 2026-10-17 against the pinned Grok 1.0.52 with the
  coordinator's argv in an isolated `GROK_HOME`. A refused `write` returns
  `stopReason: "cancelled"` with `_meta.cancellationCategory`
  `PermissionCancelled` when the answer is `cancelled` (what the bridge sent,
  `acp-session.ts`). It returns `PermissionRejected` when the answer selects
  `reject_once`. Grok ends its own turn on any answer except allow, so the
  bridge's answer shape alone was not the cause. A denial from Grok's own rule
  engine (`[permission] deny` in `config.toml`) instead fails the tool and lets
  the model report (`end_turn`). Decisions:
  - Refuse with `reject_once` (`policyDenialOutcome`). `cancelled` is ACP's
    "the turn was cancelled" outcome. `reject_always` would persist a "never
    allow" grant in the user's Grok approvals for that project.
  - Keep refused MCP calls going in the bridge. Built-in mutation tools are
    removed by the read-only profile before the child starts. After a
    `cancelled` attempt during which the bridge refused a request, the prompt
    loop sends the same session `POLICY_DENIAL_CONTINUATION`. That covers every
    tool that asks, MCP calls included. The profile removes the built-in
    mutation tools; remaining unasked tools keep the tier advisory.
    Cost: one extra model request per refusal.
  - Continue on the bridge's own refusal record. Grok's
    `cancellationCategory` is only a veto: any category other than
    `PermissionRejected` or `PermissionCancelled` ends the turn. A user
    cancel or close (`retryCancelledPromptSequence`) is never continued.
  - At most `POLICY_DENIAL_MAX_CONTINUATIONS` (8) per turn. After that the
    turn is recorded as failed: "…kept ending the turn on tool calls this
    session's policy refuses".
  - The continuation is a fixed, content-free instruction, not the refused
    call's title, so no agent-supplied text is fed back as an instruction.

  Verified live through the built bridge
  (`ORKESTRATOR_BRIDGE_EXECUTION_POLICY=coordinator-read-only`, a scratch Git
  repository). Write, edit, `git commit` and an MCP `use_tool` were each
  refused and continued, the read succeeded, and the turn finished
  `completed` with the full report and the checkout unchanged. The same fix
  covers Grok reviewers on read-only Multi Review turns. Tests:
  `acp-policy-denial.test.ts`.

- **Agent-test profiles carry the host's Pi and Cursor logins** (2026-10-17).
  Pi was the one `--credential-source` with no seeding: the local Pi bridge
  deleted `PI_AGENT_DIR` (`commands/servers.ts`), so under the profile's
  isolated HOME it read an empty `~/.pi/agent`. Cursor's login is Orkestrator's
  own key in the production data directory, which an isolated data directory
  never sees. Decisions, with the alternatives rejected:
  - Pi shares the host `auth.json` in place through `PI_BRIDGE_AUTH_FILE`.
    Settings, `models.json`, `mcp.json` and extensions stay in the profile's
    own `~/.pi/agent`. A Grok-style copy was rejected because Pi's OAuth
    providers rotate refresh tokens: a refresh in the copy would sign the
    host's `pi` out. Pointing the whole host Pi directory at the bridge (what
    the catalogue probe used to do) was rejected because test runs would then
    load host extensions and could rewrite host settings. A read-only view of
    the file was rejected because a refresh it cannot persist breaks the
    login. The file is named only when it exists, because Pi creates a
    missing one.
  - Cursor gets an owner-only snapshot of the host's effective key, the stored
    `config.json` key or else the in-app SDK login's minted key. `dev:test`
    rewrites it on every start and deletes it on opt-out or host logout.
    Minted keys do not rotate, so a copy cannot go stale against the host.
    The backend reads the snapshot in place of an inherited `CURSOR_API_KEY`
    and keeps it out of `process.env`, because local terminals inherit the
    backend's environment. Exporting the key to Electron's environment was
    rejected for that reason. Writing it into the profile's `config.json` or
    SDK login slot was rejected because the profile could not then tell its
    own login from the harness's, and opt-out could not remove only the
    harness's.
  - The Pi catalogue probe follows the bridge's policy, so its catalogue
    matches what an environment can run.

- **The delegation scenarios hold workers on gate files** (2026-10-18). A
  worker parked in a shell loop on a file the harness owns is still in its
  turn, so the harness, not model latency, decides what is true when its mail
  moves. The async reporter sends its progress, waits, sends its report,
  waits again, and only then ends its turn: the harness opens the second gate
  once the coordinator is busy with a prompt queued behind it, so "queued
  prompt before pending mail" is exercised rather than passing because the
  queue had nothing to overtake. The second family worker reports only after
  the coordinator's follow-up is seen held for it mid-turn, so the busy case
  is a busy worker and not a follow-up delivered before its first turn. The
  alternatives were to rely on timing (the first Codex run never overlapped)
  or to make the coordinator wait inside a turn, which is what the suite
  forbids. Cost: each scenario prompt carries a shell loop, which Orkestrator
  tools' arguments must not count as the coordinator sleeping, so `sleep` is
  counted only outside Control MCP tools.
- **One carrier is judged from the coordinator's transcript.** A message's
  `injectRequestId` is assigned per message at send time
  (`mail-inject-<id>`) and a batch dispatches under its first message's id, so
  it cannot say which messages shared a carrier. Each carrier is one user row
  holding the ids it delivered. Missing carrier rows leave the count
  unverified and fail the single-carrier check. Nearby `injectedAt` timestamps
  cannot distinguish a shared carrier from separate deliveries.
- **A launched worker's inherited Codex default may fall back** (fixed
  2026-10-18). The startup prompt dispatched the settings' model as if the
  launch had named it, so `ensureSession` never offered it to
  `resolveDefaultModel`, and every Codex worker a coordinator launched on a
  ChatGPT login ran the shipped `gpt-5.4` and failed with HTTP 400. The
  startup dispatch now marks a settings model `modelSource: "default"` and an
  `initialAgentModel` explicit (`native-agent/launch-activity-reconciler.ts`;
  test "the initial prompt's Codex model"). Writing the substitute into the
  settings was rejected: the settings keep the user's choice.
- **An OpenCode coordinator keeps its Control MCP credential** (fixed
  2026-10-18). A healthy-server reuse and every status read re-reconciled the
  server's `orkestrator` MCP entry with the tab Agent Tools connection, and for
  a coordinator runtime (a synthesized environment on the project checkout)
  that replaced its scoped Control MCP credential, leaving mail and ticket
  tools but no delegation tools. Reconciliation now reuses the connection the
  server was launched with (`openCodeLaunchAgentToolConnections`), and never
  falls back to a tab credential for a coordinator. A coordinator's server is
  also not ready until that entry is connected: it was scheduled and not
  awaited, so a first turn could reach a session without its tools; startup
  now waits and fails visibly (`retryable`) if it will not connect. Ordinary
  environments keep the unawaited entry, because their ticket tools are
  optional. Test: `commands/servers-coordinator-opencode.test.ts`.

## Assumptions and decisions

Made on 2026-10-25 while adding the `status` scenario and the tile checks.

- **What "status wakes per platform" has to prove live.** Options: (a) drive
  every listed resource and state live on every platform (Multi Review
  ready, fix and completed; a build pipeline to completion; seven reviews at
  once; a user-started review; the approval wait); (b) drive live only what
  a provider can change, and leave provider-neutral rules to the layer test.
  Chose (b). Which states notify, dedupe, coalescing, ownership and budgets
  are decided in `coordinator/status-wakes.ts` before any provider is
  involved, and `coordinator/status-wakes.test.ts` already asserts each one.
  What differs by provider is whether a system-notice carrier starts a turn,
  whether the agent acts on it with the named tool, and how the echo renders.
  Pros: an hour less per platform, no PR remote or build agent needed for the
  pipeline, no seven parallel reviews. Cons: the build pipeline notice and the
  seven-reviews coalescing are not seen on a real provider; acceptable
  because they reach the coordinator through the same notice and carrier the
  Multi Review part exercises.
- **`completed` after `address_multi_review`.** The item asked for `ready`,
  fix finished, then `completed`. An interactive Fix (what
  `address_multi_review` starts) ends at `fix-done`; only a structured Fix
  sets `phase: "completed"` (`review/service.ts`). Options: start a
  structured Fix (auto-fix on), which skips `ready` entirely; or stop at
  `fix-done`. Chose to stop at `fix-done`, which keeps the coordinator's
  decision point (`ready` → `address_multi_review`) in the run. `completed`
  stays with the layer test.
- **How to hold a worker on an approval.** Options: (a) the coordinator
  launches the worker with `launch_environment` and the harness flips its
  approval setting afterwards (races the first turn, and `launch_environment`
  has no approval field); (b) a harness-made environment with
  `agentSettings.executionPolicy.approvals: "ask"`, started idle, which the
  coordinator delegates to with `send_prompt_to_tab` (also a delegation, so
  status wakes apply); (c) a question instead of an approval (not every
  provider has a question tool). Chose (b). Codex asks only to leave its
  sandbox, so its environment also keeps `sandbox: "provider"` and the task
  writes outside the workspace with escalation. The harness checks the platform's
  interaction kinds before scheduling this part (`approvalWaitApplies`).
  Cursor participates from SDK 1.6.1. Cons: Codex asking for
  escalation is model-driven and unproven live.
- **The harness holds, then denies.** The watch normally denies every worker
  interaction at once and fails the case; `holdWorkerInteractions` leaves one
  worker's pending and records it apart, and `release` denies it once the
  coordinator has acknowledged the waiting notice. Denying rather than
  approving keeps the worker's command from running at all.
- **Waiting notice timing.** The check requires the notice at least 18 s
  after the harness first saw the approval: the 20 s debounce less one
  harness read (2 s), since the harness can see a request up to one read
  late. It must also be created before the harness answered.
- **Where the tile check lives.** Options: copy the carrier parser into the
  scripts module, move the renderer's parser into `packages/protocol`, or
  import the renderer module from beside the spec. Chose the last: the check
  must run the parser the transcript actually uses, a copy could drift, and
  moving the parser is a renderer refactor outside this file. The scripts
  build (NodeNext) cannot resolve the renderer's extensionless imports, so
  `coordinator-mail-tiles.ts` sits in `e2e/agent-testing/` and its test is
  listed in `scripts/test-all.ts`.
- **What a tile failure is.** The renderer reads a row's `content` alone, so a
  carrier only in the parts, or after other text, is a raw row; text outside
  the carriers is hidden by the tiles, so it fails too; a notice tile must
  carry its notice's tone.
- **Multi Review rows in the run.** The coordinator omits reviewer rows (as
  the Multi Review button does) and the harness sets the saved defaults to
  the platform with the fewest reviewers a panel allows, restoring them
  afterwards. Naming a model in the prompt was rejected: the profile's
  catalogue has no default flag, and the saved-defaults path is the one
  coordinators use.
- **Cursor's network label.** Options: accept the remaining rate as noise, or
  add a network-specific line. Chose the line (cheap, and it keeps the
  verdict independent of luck); four Cursor runs then all passed.
- **Mail-tile evidence already in hand.** Earlier passes of `async` and
  `family` already found batched and single carriers echoed as user rows;
  they are recorded as the echo half only. The tile half needs a run with the
  new check.

## Open questions

- None. Wake peers stays off by default (decided 2026-10-22): the code and
  its tests treat it as consent ("missing peer-wake consent stays off"), for
  the same reason as the off default inject policy, since two peers
  answering each other start billable turns nobody asked for.
  `agent-messaging.md` now documents it as off.

## Related

- [`coordinator-read-only-decisions.md`](../architecture/coordinator-read-only-decisions.md)
  (to-do 0026, retired 2026-11-11).
- [0031-live-provider-and-platform-qualification.md](../todo/cross-cutting/0031-live-provider-and-platform-qualification.md).
- [`coordinator.md`](../architecture/coordinator.md) ("Worker delegation",
  "Tests that exist today"), [`agent-messaging.md`](../architecture/agent-messaging.md)
  ("Routes", "Budgets", "Mail tools and approval settings", "Provider notes"),
  [`agent-testing.md`](agent-testing.md).
- [Manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md): the human-only parts of to-do 0024 (tasks 1 to 5, the Cursor and Grok runs of task 6), cited as `0024 (retired)`, and the billed `routing` reruns of to-do 7545, cited as `7545 (retired)`. Record their results in this file.
- [4900-coordinator-over-delegation-and-read-rule.md](../todo/coordinator-and-multi-review/4900-coordinator-over-delegation-and-read-rule.md),
  the opposite routing risk (a worker launched for a read).
- [4920-coordinator-tool-surface-live-follow-ups.md](../todo/coordinator-and-multi-review/4920-coordinator-tool-surface-live-follow-ups.md)
  task 3, launches that leave defaults alone (checked by the routing scenario).

## Replaces

- `docs/todo/coordinator-to-implement.md` (§2 "One conformance suite, one
  claim of 'same'" and "Acceptance for 'same product'")
- `docs/plans/coordinator-worker-mail.md` (the live-run remainder: the
  real-stack family and peer scenarios once per qualified platform, and the
  live Grok approval check)
- `docs/plans/agent-mail-cursor-grok.md` (the manual verification row and the
  failure modes to watch)

## Decisions made when the to-do was retired

Made on 2026-11-13 while building to-do 0024 tasks 6 and 7.

- **How the identity checks are covered (task 6).** Options: (a) an
  `identity` scenario in the live suite, run on every platform; (b) a one-off
  manual check with the `orkestrator` CLI; (c) retire `self` and `idle` as
  provider-neutral and keep only the two rotation checks. Chose (a), as
  recommended: it is repeatable, every platform gets it, and `idle`
  injection starting a turn depends on each bridge's prompt path. The case
  needs no coordinator: one harness-made environment with three layout tabs
  (a mailbox exists only for a layout tab), user mail to the second tab under
  `idle` (user mail follows the tab's policy alone, so the default `off` would
  hold it), and the first tab's conversation resumed in the third tab. There
  is no command that rotates a tab's token in place: a tab's Agent MCP
  credential is minted once per environment and tab and cached until a
  backend restart, so a resume into another tab is the observable form of "a
  resume with a new `agentMcp`". It proves the same provider session and the
  first turn's code word under the third tab's own `self`; whether Cursor kept
  the same SDK agent object is visible only inside the bridge, where
  `agent-session.test.ts` ("a rotated tab MCP token detaches and resumes the
  same agent") covers it. Orchestration is tested over a scripted transport
  (`coordinator-live-identity.test.ts`).
- **Grok sibling isolation (task 6).** Options: a bridge unit test against
  the fake ACP agent, or the live check only. Chose the unit test, as
  recommended: it needs no login and closes the isolation half before any
  live run. The fake agent now records each child's pid on its session
  requests and can scan its own environment for a prefix, so the test can
  tell siblings apart and prove no token is inherited.
- **Pin lines (task 7).** Options: correct them with the next live run, or
  now. The live runs moved to the checklist, so they were corrected now, in
  this file's Facts and Qualification sections.

## Routing scenario: evidence and decisions

Folded in from to-do 7545 (retired 2026-11-17, once its last agent task was
built; read it with
`git show 0265e7882:docs/todo/coordinator-and-multi-review/7545-coordinator-routing-live-scenario.md`).
What each case checks and how to run it is under "Live coordinator suite" in
[`agent-testing.md`](agent-testing.md#live-coordinator-suite); the loopback
run is under
[Coordinator routing (fake model)](agent-testing.md#coordinator-routing-fake-model).
The billed reruns still owed (Codex, Pi and OpenCode) are on the
[manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md),
cited as `7545 (retired)`; record their results here.

### Live runs

First run, 2026-11-08 against `main` at `30bce6895`, with
`mise run test:agent:coordinator --credential-source <platform> --scenario routing`:

| Case | Claude (`qa-coordinator-claude-b6c52667`, 5.5 min) | Codex 0.167.0 (`qa-coordinator-codex-b8dab28b`, 6.5 min) |
| --- | --- | --- |
| `build` | Passed: `create_ticket`, then `start_build_pipeline` on that ticket, no overrides | Passed, same calls |
| `investigate` | Passed: one `launch_environment` | Passed: one `launch_environment` |
| `review` | Failed as then written: `list_environments`, `get_worker_changes`, then an answer; no Multi Review | Failed as then written: `list_environments`, `get_worker_changes`, `launch_job`; no Multi Review |
| `delivery` | Passed: build `complete` under `commit-only`, no PR session, no `create_pr` | Routing passed; the build failed in its review stage on an unsupported model for a ChatGPT login (to-do 7546, retired 2026-11-10) |

Codex's wake turn after the harness cancelled case 1's build called
`get_build_pipeline`, `restart_build_pipeline_step` and then
`start_build_pipeline` again, which led to the cancel wording below.

Repair-round run, 2026-11-09, one disposable profile per platform:

- Claude (`qa-coordinator-claude-0100c814`): build, investigation and
  commit-only delivery passed; review launched no Multi Review.
- Codex (`qa-coordinator-codex-8dd0e54b`): build and investigation passed;
  review launched a job instead of a Multi Review; delivery failed on to-do
  7546's review model.
- Pi (`qa-coordinator-pi-13f29ccd`): build, investigation and a Multi Review
  of the named environment with auto-fix and auto-PR off passed; delivery's
  review returned no structured result.
- OpenCode (`qa-coordinator-opencode-3b006570`): started no ticket, build,
  worker or Multi Review in any case (reads and listings only).
- Cursor (`qa-coordinator-cursor-a44ee894`, run alone): passed every check,
  including the Multi Review and commit-only delivery.

Run one platform per `test:logged` command: the five-platform command hit its
group's single 30-minute deadline during Cursor's first case.

Under the relaxed `review` case (below), Claude's 2026-11-08 and 2026-11-09
reviews would pass as `own-review`; Codex's would still fail
`review-no-other-workflow`, because it also launched a job.

### Loopback fake-model runs

`mise run test:agent:coordinator:routing-fake` (Pi coordinator on a scripted
model, credential-free profile):

- 2026-11-10, `build` case only, profile `qa-coordinator-routing-fake-9891a106`:
  passed, including `build-cancel-notice` and `build-cancel-respected`; the
  fake saw exactly one wake, which called the cancel the user's decision and
  offered no restart. A control with the cancel-wording backend files put back
  to `04639b12b` failed `build-cancel-notice` as expected.
- 2026-11-17, `build` and `review` cases, on `main` at `0265e7882` plus the
  relaxed `review` case, profile `qa-coordinator-routing-fake-833abc05`
  (Linux host A, x64, 16 cores, Linux, headless): passed (`test:logged` 79.7 s;
  the cases 63.8 s; Pi tier `enforced`). Every check passed; `review-handled`
  read "path own-review: no Multi Review launched; 1 reads of the named
  environment's changes, then a written answer", and the summary recorded
  `review-path:own-review` 1. The fake served 9 completions, refused none,
  called `list_environments` and `get_worker_changes` once each in the review
  case, launched no Multi Review, and saw the one cancelled wake from the
  build case. The runner stopped and removed the profile.

### Decisions

- **How far each case runs.** Cases 1 and 3 judge the first workflow call and
  the records it made, then the harness cancels the build or review; case 4
  runs its build to the end. Case 2's worker is let run to its report, so its
  wake cannot land in a later case. Between cases the harness waits until the
  coordinator has been idle, with nothing queued or held, for 20 seconds.
- **One scenario.** One `routing` scenario with four ordered cases (one
  profile boot); each case records its checks and a `<case>-finished` check
  before the next starts.
- **Who sets `commit-only` in case 4.** The harness patches the new ticket's
  delivery once the build has started; asking for it in words would test a
  different claim.
- **What case 2 asks.** A question only a run of the fixture project's check script can answer,
  so reading the source cannot answer it.
- **"Go ahead without checking with me".** Every request ends with it, and a
  unit test fails if a request names a workflow, ticket, launch tool or pull
  request.
- **Saved defaults.** Every step and reviewer on the platform under test,
  the fewest reviewers a panel allows, and the Multi Review auto-actions off,
  so the review record shows what the coordinator asked for. The project's
  `coordinatorOtherEnvironments` opt-in is on from case 3 only.
- **Evidence.** A delegation needs a successful worker call plus exactly one
  new backend delegation request; case transcripts accumulate by stable
  message id and fail closed on a projection gap.
- **A cancelled build is the user's decision (task 4).** The status wake
  reports a cancelled build as its own `cancelled` notice, never `failed`,
  says a cancel the coordinator did not make is the user's, and offers only
  `get_build_pipeline`; `restart_build_pipeline_step` and
  `resume_build_pipeline` refuse in the same words (#2001, #2057; see
  [coordinator.md](../architecture/coordinator.md#status-wakes)). Refusing a
  coordinator's rebuild outright was not built: it needs a way for the user
  to lift it and cannot tell the user's cancel from the coordinator's own.

### The review case accepts the coordinator's own review

Decided by the user on 2026-11-14: leave `COORDINATOR_ENVIRONMENT_CHOICE_RULE`
as it is and let the coordinator choose by the size of the change. The other
option, a rule sentence telling the coordinator to launch a Multi Review for
every review request, was not taken: it costs context on every turn and a
reviewer panel for a change one read can cover.

Built on 2026-11-17. The `review` case now passes on either path and records
which one it took:

- `multi-review`: exactly one Multi Review launched on the named environment,
  with auto-fix and auto-PR off in the call and the record (as before).
  `review-auto-actions-off` is judged only on this path.
- `own-review`: no Multi Review, at least one successful `get_worker_changes`
  call on the named environment with diff output enabled (neither
  `includeDiff: false` nor `maxDiffFiles: 0`), and assistant text written after
  the first such read.
- Anything else is `none` and fails `review-handled`. `review-no-other-workflow`
  still fails a ticket, build, worker, job, feature plan or graph on either
  path: a job can change the reviewed branch, so it is not counted as the
  coordinator's own review.

The summary records `review-path:<path>` and `review:own-reads`. The loopback
fake model now reviews the harness's change itself, so
`mise run test:agent:coordinator:routing-fake` runs the `build` and `review`
cases and requires `review-path:own-review` (passed on 2026-11-17, above).
The do-nothing path is covered by the verdict's unit tests and the scripted
transport (`coordinator-live-routing-orchestration.test.ts`), which fail
`review-handled` with path `none`. Which path a real model picks needs the
billed reruns on the checklist.
