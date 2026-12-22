---
id: 1008
title: "Environment naming uses the lean one-shot run"
phase: 1
plan: "X-5"
status: done
depends_on: []
blocked_by: ""
owner: ""
branch: "network-bytes-fixes-fef058474588-r1"
pr: "pull request from branch network-bytes-fixes-fef058474588-r1 (opened by the build pipeline)"
updated: 2026-12-12
---

# 1008 · Environment naming uses the lean one-shot run

- **Report:** [X. GitHub, git and npm](../../docs/reports/2026-12-11-network-bytes-review.md#x-github-git-and-npm) (X-5)
- **Depends on:** none
- **Batch:** small backend fixes, with [1002](1002-node-summary-rows-without-opening-prompts.md), [1005](1005-pr-batch-contexts-only-when-due.md), [1006](1006-background-fetch-without-tags.md), [1007](1007-lean-tool-schemas.md), [1009](1009-conditional-small-outbound-reads.md), [1013](1013-identity-for-host-bridges.md), [1014](1014-watched-pr-sweep-only-when-notifying.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/backend/src/core/commands/agent-support.ts`, `session-title-runners.ts`. Read first: [agent-engines.md](../../docs/architecture/agent-engines.md) (session titles).

## Goal

Naming a new environment sends the same small request a session title does, not a full agent run's.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| X-5 | Naming runs `codex exec … --ephemeral --ignore-user-config --ignore-rules` with none of the catalogue and feature disables the title runner uses. | `apps/backend/src/core/commands/agent-support.ts:637-654`; `apps/backend/src/core/session-title-runners.ts:81-83` | 15 to 40 KB of request against about 2 KB, per new environment and per retry (estimate) | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Build the naming run from the title runner's one-shot arguments.

## Tests

- [x] The naming command line carries the lean flags.
- [x] A naming run against the fake model still returns a usable name.

## Invariants to keep

- Naming stays tool-free and bounded.
- A failed naming run never blocks environment creation.

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [x] The naming run and the title run share one argument builder.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Request sizes against a real provider were not measured; that needs a paid call and the user's approval.

## Notes

- **2026-12-12, drift.** `generateEnvironmentNameWithCodexExec` is at `apps/backend/src/core/commands/agent-support.ts:627-662` and still ran `codex --model … --sandbox read-only --cd <tmp> exec --skip-git-repo-check --ephemeral --ignore-user-config --ignore-rules --output-last-message <file> <prompt>`: no one-model catalog, no feature disables, no config overrides, and the prompt on the command line. The title runner's builder is now `buildCodexOneShotCommandArgs` in `session-title-runners.ts` (also used by voice chat replies). Callers: `renameEnvironmentFromPrompt` (same file) and `features/build.ts`. The finding holds.
- **What changed.** Naming writes a one-model catalog (`buildCodexOneShotModelCatalog`, "Environment name generator", tool-free base instructions) and a `{ slug }` output schema into its own temporary directory, runs `buildCodexOneShotCommandArgs` there with the slug prompt on stdin, reads the output file (capped at 64 KiB) and removes the directory. Parsing and sanitising are unchanged (`parseSlugFromResponse`, `sanitizeGeneratedEnvironmentName`). An optional `run` and `temporaryRoot` exist for tests.
- **Side effect.** The prompt no longer appears in the process list, since it travels on stdin.
- **Invariants.** The run stays tool-free and bounded (90 s timeout, output cap); a failure still throws to the callers, which keep the placeholder name as before.
- **Tests.** New `commands/agent-support-environment-name.test.ts`, driving a fake `codex` in the managed toolchain directory: the command line equals `buildCodexOneShotCommandArgs(...)` (every feature disabled, user config ignored, skills off, prompt on stdin only, temporary directory removed); a fake model answer `{"slug": "Fix Login Bug!"}` yields `fix-login-bug`; a failing run throws and leaves nothing behind. `features/build.test.ts` and `commands/agent-support.test.ts` still pass.
- **Not measured.** The request size against a real Codex login (a paid call). The 15–40 KB against about 2 KB figure stays the report's estimate.
- **Doc.** `docs/architecture/agent-engines.md` (Session titles).
- **2026-12-12, follow-up.** Two older tests still pinned the old run and were missed by the first commit: `apps/backend/tests/commands-registry-environments-create.test.ts` ("renames environments from prompts using codex exec output") expected the old argv, and the public API harness's stub `codex` (`public-api/test-support.ts`) logged only argv, so `public-api-schedules.test.ts` found `-` where the prompt was. A second 1008 commit updates both; they pass through `mise run test:files`.
