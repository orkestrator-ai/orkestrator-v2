# MCP management (0039) validation: Codex and Claude bridge suites under host load

- **ID:** 9877
- **Status:** resolved
- **Date observed:** 2026-10-22
- **Context:** validating the 0039 MCP management branch (Codex MCP status paging, Claude MCP error redaction, shared `@orkestrator/protocol/secret-redaction`) while a live Pi MCP Playwright run drove a `dev:test` profile on the same Mac.
- **Original commands and failures:**
  - `ORKESTRATOR_TEST_WORKERS=4 mise run test:logged -- --name codex-bridge-tests -- bun run --cwd bridges/codex-bridge test:bridge`: 2227 passed, 6 failed. One was real and fixed in the same change (`runtime health > uses global MCP inventory for a lazily restored thread without re-attaching it`: the paged MCP list added `nextCursor: null` to a response that had none). The others: `Codex session titles` (four cases, timeouts up to 30 s) and `health > reports engine state, generation and counters` (5 s timeout).
  - `ORKESTRATOR_TEST_WORKERS=4 … bridges/claude-bridge test:bridge`: 1598 passed, 6 failed: `Bash command change measurement` (three cases, "Timed out waiting for condition"), `Claude CLI execution policy qualification > control` (37 s), `json file cache > slices > caches an absent slice…` (21.6 s), and the live MCP probe (see 0671).
  - Default workers, `mise run test:logged -- --name codex-bridge-tests -- bun run --cwd bridges/codex-bridge test:bridge`: 2228 passed, 5 failed: `one assistant row per model response > a row past the tracking bound still takes its late updates` (22.4 s), `sub-agent probes on frozen rows` (two cases), `Codex session titles > hard-kills a timeout-resistant process before rejecting`, `transcript tool output helpers > stringifies primitive and structured output…` (936.7 s).
  - Default workers, `… bridges/claude-bridge test:bridge`: 1603 passed, 1 failed: `Claude Agent SDK runtime environment > calls the real gh reader with the expected argv and trims its output` (2.0 s).
- **Isolated reruns** (each owner alone, `bun test --preload ../../tests/setup-node.ts ./<file>` from the bridge directory, after the live run had finished): `src/app-server-runtime-rows.test.ts` 12/12, `src/session-titles.test.ts` 18/18, `src/subagent-transcript.test.ts` 82/82, `src/app-server-runtime-lifecycle.test.ts` with `src/engine/app-server-engine.test.ts` 334/334 (after the fix); Claude `src/services/runtime-env.test.ts` 12/12, `src/services/command-changes.test.ts` 8/8, `src/conformance-execution-policy-live.test.ts` 4/4, `src/services/json-file-cache.test.ts` 16/16.
- **Hypothesis:** timing under load: every failure is a timeout or a wait, the set differs between runs, and none touches the changed code except the fixed one. Not proven.
- **Complete suite:** `mise run test:logged -- --name full-test -- mise run test` failed (699.4 s; bridges and the codex protocol lockfile group passed). Root group 3219 passed, 4 failed: four `container firewall policy` cases at the 5 s timeout (family of 0192); `tests/unit/firewall-policy.test.ts` then passed alone, 24/24. Workspace group: `Codex sub-agent cards … across a fresh backend and a cold restart` (recurrence of 0310; `apps/backend/tests/codex-subagent-cards.test.ts` passed alone, 1/1), `pdf-thumbnail through the worker > refuses over the page ceiling…` (30.9 s; `src/core/transcript-artifacts/preview-print.test.ts` passed alone, 12/12), and five tmux cases that fail alone and on the unchanged base (recorded under 0236; not a flake on this host).

## Sweep note (2026-12-08)

Reviewed in the 2026-12-08 aggregate-validation-runs flake sweep (base
`922113751`); kept open.

- **Covered:**
  - `runtime health > uses global MCP inventory for a lazily restored thread
    without re-attaching it`: not a flake (a real defect fixed in the same
    change).
  - `Codex session titles` (four cases, and `hard-kills a timeout-resistant
    process before rejecting`): file `bridges/codex-bridge/src/session-titles.test.ts`
    deleted in `71fda8500`; also
    [0064](../agent-bridges/0064-codex-session-titles-rejects-spawn-nonzero-signa.md)
    and [0472](../agent-bridges/0472-codex-title-helper-process-discovery.md)
    (resolved).
  - `health > reports engine state, generation and counters`
    (`bridges/codex-bridge/src/app-server-runtime-lifecycle.test.ts`, 5 s
    default, 2026-10-22): fixed by `6302f96c6`.
  - `Bash command change measurement` (three cases,
    `bridges/claude-bridge/src/services/command-changes.test.ts`):
    [5562](../agent-bridges/5562-claude-command-changes-slow-snapshot-cutoff.md)
    and
    [0269](../agent-bridges/0269-claude-command-changes-beforeall-spawnsync-hang.md)
    (resolved).
  - `Claude CLI execution policy qualification > control`
    (`bridges/claude-bridge/src/conformance-execution-policy-live.test.ts`):
    [1165](../agent-bridges/1165-claude-live-cli-qualification-aggregate-timeouts.md)
    (resolved).
  - Live MCP probe: the case points at
    [0671](../backend-services-and-tooling/0671-fix-path-login-shell-aggregate-timeout.md)
    (resolved).
  - `Claude Agent SDK runtime environment > calls the real gh reader with the
    expected argv and trims its output`
    (`bridges/claude-bridge/src/services/runtime-env.test.ts`):
    [0197](../agent-bridges/0197-claude-runtime-gh-reader-aggregate-timeout.md)
    (resolved).
  - Four `container firewall policy` cases at 5 s (`tests/unit/firewall-policy.test.ts`):
    [0192](../environments-and-containers/0192-firewall-bootstrap-shell-timeout.md)
    and
    [0632](../environments-and-containers/0632-firewall-policy-probe-budget.md)
    (resolved).
  - `Codex sub-agent cards … across a fresh backend and a cold restart`
    (`apps/backend/tests/codex-subagent-cards.test.ts`):
    [0310](../native-agents-and-transcripts/0310-codex-subagent-cards-projection-wait-timeout.md)
    (open).
  - Five tmux cases: not a flake (fail alone and on the base; recorded under
    [0236](../backend-services-and-tooling/0236-tmux-teardown-cleanup-rejection.md)).
- **Still uncovered:** all last observed 2026-10-22. The record lacks
  timeout diagnostics for these observations. Reported elapsed time can
  exceed the configured deadline under contention, so the effect of Bun's
  then-default 5 s budget remains unknown. No owning case matches:
  - `json file cache > slices > caches an absent slice without re-parsing,
    and revalidates on change`
    (`bridges/claude-bridge/src/services/json-file-cache.test.ts`) - failed
    at 21.6 s (0017 and 0146 own a different test in the file).
  - `one assistant row per model response > a row past the tracking bound
    still takes its late updates`
    (`bridges/codex-bridge/src/app-server-runtime-rows.test.ts`) - 22.4 s.
  - `sub-agent probes on frozen rows` (two cases, same file) - symptom not
    recorded.
  - `transcript tool output helpers > stringifies primitive and structured
    output without inventing missing output`
    (`bridges/codex-bridge/src/subagent-transcript.test.ts`) - recorded as
    936.7 s.
  - `pdf-thumbnail through the worker > refuses over the page ceiling with
    metadata only, and invalid documents`
    (`apps/backend/src/core/transcript-artifacts/preview-print.test.ts`) -
    30.9 s.
- **Tried:** searched every group index and case file for each test name and
  owning file; only the cases above match. No rerun (the sweep's five reruns
  went to other cases).
- **Needed:** owning cases in agent-bridges (Codex rows, sub-agent
  transcript, Claude JSON cache) and design-canvas-and-artifacts (PDF
  thumbnail) recording the symptom of each. Recover the runner's timeout
  message or assertion error and verify the historical test budget before
  classifying the failure, then record isolated reruns.

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. The Claude cache selection passed as part of 105 tests
and the Codex row and transcript owners passed 114/114 at two workers. Missing
historical diagnostics for cache, row, output and PDF failures prevent matching
them to one timer. Need per-test errors from a failing run.

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| `caches an absent slice without re-parsing…` | `bridges/claude-bridge/src/services/json-file-cache.test.ts` | Passed 5 of 5 under load. |
| Three cases on rows past the tracking bound and sub-agent probes | `bridges/codex-bridge/src/app-server-runtime-rows.test.ts` | Passed 4 of 4 under load. |
| `stringifies primitive and structured…` | `bridges/codex-bridge/src/subagent-transcript.test.ts` | Passed 4 of 4 under load. |
| `refuses over the page ceiling…` | `apps/backend/src/core/transcript-artifacts/preview-print.test.ts` | Passed 5 of 5 under load. |

Every other test this file names is listed under **Covered** in the sweep note
above: fixed, removed, not a flake, or in a case of its own.

The other 8 unit test files named here that still exist also ran under load; 7
passed every run.

- `conformance-execution-policy-live.test.ts`: two of its four cases need the command
  sandbox's tools, which this host does not have; own case
  [1165](../agent-bridges/1165-claude-live-cli-qualification-aggregate-timeouts.md).

Closed: nothing in this file is left without an owner.
