# Agent SDK and CLI bump survey (2026-12-11)

Status: Research report. Nothing was changed: no pin, code, `package.json` or
lockfile, and no provider was signed in to or billed. It feeds the plan for
the bump pipelines.

Surveyed against `main` at `cd73776d4`. The procedure followed is
[`docs/development/upgrade-agents.md`](../development/upgrade-agents.md). Pins
come from `packages/toolchain/src/manifest.ts`, the bridges' `package.json`
files and `docker/Dockerfile`.

## How this was researched

- **Upstream versions:** read on 2026-12-11 from the npm registry (`dist-tags`
  and `time`), GitHub releases (`gh api repos/<owner>/<repo>/releases`) and the
  Grok channel pointers in `storage.googleapis.com/grok-build-public-artifacts/cli/`.
- **Changelogs:** release notes and upstream `CHANGELOG.md` files.
- **Diffs:** `.d.ts` typings and bundles diffed between the pinned and target
  tarballs. Codex's app-server protocol was regenerated for both versions with
  the repository's own generation commands (`generate-ts`,
  `generate-json-schema`) in throwaway `HOME`/`CODEX_HOME` directories. The
  regenerated 0.173.0 output is byte-identical to the committed
  `bridges/codex-bridge/src/app-server/generated/typescript`.
- **Binaries:** Claude, Grok and Antigravity were read with `strings` only, never
  executed.
- **Unconfirmed claims** are marked as such. Anything that needs a live,
  signed-in or billed run is listed under
  [Needs a login or billed turns](#needs-a-login-or-billed-turns-manual-test-checklist).

## Current pin and latest stable

| Package | Current pin | Latest stable (date) | Source | Newer? |
| --- | --- | --- | --- | --- |
| `@anthropic-ai/claude-agent-sdk` | 0.3.335 | **0.3.341** (2026-12-09), npm `latest` | npm | yes |
| `@anthropic-ai/sdk` | 1.16.0 | **1.20.0** (2026-12-10) | npm | yes |
| `claude` CLI (`@anthropic-ai/claude-code`) | 2.1.335 | **2.1.341** (2026-12-09), npm `latest` | npm | yes |
| `codex` CLI / app-server (`@openai/codex`) | 0.173.0 | **0.177.1** (2026-12-11) | GitHub `rust-v0.177.1`; npm `latest` | yes |
| `opencode2` (`@opencode/cli`) | 2.4.4 | **2.5.1** (2026-12-09) | npm `latest`; GitHub anomalyco/opencode | yes |
| `@cursor/sdk` | 1.5.3 | **1.5.7** (2026-12-10) | npm `latest` | yes |
| Grok Build CLI (1.x `cli/stable`) | 1.0.100 | **1.0.106** (pointer modified 2026-12-07) | `cli/stable` pointer | yes |
| Antigravity CLI (`agy`) | 1.5.23 | **1.5.29** (2026-12-11) | GitHub google-antigravity/antigravity-cli | yes |
| `@earendil-works/pi-coding-agent` | 1.8.0 | **1.9.1** (2026-12-10); 1.10.0 see notes | npm; GitHub `v1.9.1` | yes |
| `@earendil-works/pi-ai` | 1.8.0 | 1.10.0 (2026-12-11); **1.9.1** to match | npm | yes |
| `@earendil-works/pi-agent-core` | 1.8.0 | 1.10.0 (2026-12-11); **1.9.1** to match | npm | yes |
| `pi` CLI bundle | 1.8.0 | **1.9.1** (2026-12-10) | GitHub earendil-works/pi releases | yes |
| `@agentclientprotocol/sdk` | 2.12.1 | **2.15.0** (2026-12-11) | npm; GitHub agentclientprotocol/typescript-sdk | yes |
| `@modelcontextprotocol/client` and `/server` | 2.4.0 | **2.5.0** (2026-12-08) | npm; GitHub modelcontextprotocol/typescript-sdk | yes |
| `@modelcontextprotocol/node` | 2.1.2 | 2.1.2 | npm | no |
| `@modelcontextprotocol/sdk` (claude-bridge) | 1.32.2 | 1.32.2 | npm | no |
| `gh` support tool | 2.106.0 | **2.107.0** (2026-12-10) | GitHub cli/cli | yes |

### Notes on the table

**Claude.**
- npm `stable` for `@anthropic-ai/claude-code` is 2.1.332, which is older than
  the pin. The runbook tracks `latest`, so the target is 2.1.341.
- 0.3.345 / 2.1.345 (2026-12-10) are published but untagged, and `next` is
  0.3.346 / 2.1.346. Neither is a target. Their notable changes are listed
  under Claude.
- The 0.3.341 package's `claudeCodeVersion` is 2.1.341, matching the CLI
  target.

**Codex.**
- Every tag from 0.174.0 to 0.177.1 is stable.
- Do not pin 0.176.0 or 0.177.0: their Linux musl x86-64 builds could require
  AVX/BMI2, which upstream #66998 fixed in 0.176.1 and 0.177.1. 0.177.1 is
  0.177.0 plus three commits.
- Do not pin 0.175.0 either: it briefly made `auto_review` the default
  approvals reviewer, which 0.176.0 reverted.
- All four binaries and all four `codex-code-mode-host-<target>` companions are
  published for 0.177.1.

**Pi.**
- `pi-coding-agent` 1.9.1 pins `pi-ai` and `pi-agent-core` (and `pi-mcp`,
  `pi-tui`, …) at exactly 1.9.1.
- 1.10.0 of all three is on npm. The `pi-coding-agent` 1.10.0 tarball returned
  404 at first and 200 later the same evening. GitHub has a `v1.10.0` tag but
  **no release and no bundles** (`gh api …/releases/tags/v1.10.0` → 404 at the
  time of writing).
- The SDK and the CLI must match (`tests/unit/version-drift.test.ts`), so the
  only coherent target today is **1.9.1 everywhere**. 1.10.0 becomes coherent
  once the GitHub release publishes all four bundles.

**Grok.**
- `cli/alpha` is 1.0.111, `cli/unified/latest` (2.0) is 2.0.15 and
  `cli/unified-alpha/latest` is 2.0.20.
- 1.x is still advancing alongside 2.0: the stable pointer moved on 2026-12-07,
  and alpha builds landed daily from Dec 2 to Dec 10. So step 9 of the Grok
  runbook (the move to 2.0) is **not** triggered.

**Assets.** Every target here has all four platform assets the manifest needs:
Codex, Pi v1.9.1, Antigravity 1.5.29 (eight assets each), Grok 1.0.106 and
`gh` 2.107.0.

## Per provider

### Claude: Agent SDK 0.3.341, CLI 2.1.341, Anthropic SDK 1.20.0

**Sources:**
- `sdk.d.ts` / `sdk-tools.d.ts` diffs of 0.3.335 against 0.3.341 (the tarballs
  ship no changelog).
- `raw.githubusercontent.com/anthropics/{claude-agent-sdk-typescript,claude-code,anthropic-sdk-typescript}/main/CHANGELOG.md`.
- `strings` on the 2.1.341 Linux binary from the npm platform package.

#### Changelog and bridge impact

- **SDK message types and `system` subtypes:** unchanged. The `SDKMessage`
  union and every `subtype:` literal are textually identical in 0.3.335,
  0.3.341 and 0.3.346. `HANDLED_SDK_MESSAGE_TYPES` and
  `SYSTEM_SUBTYPE_DISPOSITIONS` (`bridges/claude-bridge/src/types/index.ts`)
  need nothing.
- **Typecheck break: `SDKStartupFailureReason` gains `org_signin_ended`.**
  `claudeStartupFailureMessage` in
  `bridges/claude-bridge/src/services/session-manager-prompt-handlers/result.ts:43`
  is an exhaustive `switch` that must return a string, so it needs a new case.
  2.1.341 now writes these startup-failure results without
  `CLAUDE_CODE_STARTUP_FAILURE_RESULTS`.
- **`task_notification` gains `reason: 'unfinished_at_resume'` and
  `task_type`** (0.3.337). `session-manager-task-records.ts` keeps only
  `"worker_restart"`, so the new reason is dropped at runtime. Whether the
  widened union breaks the bridge's own `BackgroundTaskSystemMessage` type is
  unconfirmed.
- **`canUseTool` additions:** an `autoModeUnchecked?: true` option, a new
  `askWhenAutoModeCannotCheck` query option (0.3.339),
  `SDKPermissionDenial.auto_mode_unchecked`, and
  `PermissionDecisionClassification` `'config'`. All are additive.
- **Behaviour changes:**
  - *0.3.340:* `acceptEdits` no longer auto-allows `mv`. Expect more approval
    cards in "Accept edits" (`claude-query-config.ts`, `routes/session.ts`).
  - *0.3.337:* an action auto mode could not check now ends the run with
    `is_error: true` unless `CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR=1`.
    This affects the `auto` approval mode.
  - *0.3.337:* the `rewindFiles()` error text lost its "Failed to rewind: "
    prefix. The bridge only wraps the message, so this is harmless.
  - *0.3.339:* partly streamed text is kept as an `aborted: true` assistant
    message.
  - *0.3.341:* init `plugin_errors` also lists missing managed plugins.
- **Other additive types:** `McpServerProvenance.built_in`,
  `SDKControlInitializeResponse.resumes_deferred_tool`, and the settings
  `customHeadersHelper`, `lockedEffortLevel` and `sandbox.credentials.preset`.
- **`sdk-tools.d.ts`:** `ClaudeDesignInput`/`Output` are removed (unused).
  `BashInput`/`MonitorInput` gain `allowed_domains`. `AskUserQuestionInput`/
  `Output` and `toolConfig.askUserQuestion.previewFormat` are byte-identical.
- **Deprecation (0.3.340):** the `@modelcontextprotocol/sdk` v1 peer will become
  `@modelcontextprotocol/server ^2.3.0` in a later 0.3.x. At 0.3.346 it is still
  `^1.29.0`, and the bridge declares 1.32.2.
- **`@anthropic-ai/sdk` 1.20.0:** the three imported types (`ImageBlockParam`,
  `TextBlockParam`, `ContentBlockParam`) have byte-identical declarations. The
  only member change is an optional `ToolResultBlockParam.status`. The
  changelog lists no breaking change for 1.17–1.20.

#### New user-facing functionality

- **`askWhenAutoModeCannotCheck`:** sends auto-mode actions the classifier could
  not check to `canUseTool` instead of refusing them. This fits Orkestrator,
  which always has a person to ask.
- **Background skills:** a "Run in background" option for skills.
- **Sandbox credentials:** `sandbox.credentials.preset` (`standard` or `none`).
  2.1.341 stops sandboxed commands reading SSH, cloud and Claude token stores by
  default.
- **Gateway tokens:** `customHeadersHelper`, for gateways that need short-lived
  tokens.
- **Plugins:** `/plugin install <git address>`.
- **Fork fix:** `resumeSessionAt` with `forkSession` now works for messages from
  before a compaction.
- **Other:** `lockedEffortLevel` (managed settings only) and
  `BASH_DEFAULT_BACKGROUND_TIMEOUT_MS`.

#### Runbook risks

| Check | Finding | Trips? |
| --- | --- | --- |
| New SDK message types or `system` subtypes | none | no |
| Startup reasons | `org_signin_ended` | **yes** (typecheck) |
| `canUseTool` / AskUserQuestion | Schema and redelivery unchanged. 0.3.345 (not a target) marks later tool calls in the same reply as skipped once AskUserQuestion is answered. | low at 0.3.341 |
| **Account-switch refusal** | 2.1.339–2.1.340 make `claude -p` stop before continuing another account's or API key's session (rolling out). `--allow-account-switch` / `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` bypass it; both strings are in 2.1.341. Orkestrator's automatic account switching resumes a conversation from another account. Unconfirmed whether this covers SDK stream-json runs. | **likely, in production** |
| State layout | The `claude-directory` docs page still lists only `~/.claude/projects/` (resume, continue, rewind) and `file-history/` (checkpoints) as needed. New entries (`.orphaned-`/`.superseded-` transcripts under `projects/`, `dev-mods/`, `uploads/`) are dropped or already covered. | no |
| OAuth refresh probe | Not run (it executes the binary). The changelog changes Team/Enterprise expiry handling (2.1.340) and a slow-renewal sign-in loss (2.1.337). | unknown; run `claude-host-refresh-trigger-probe.ts` |
| Capacity retries | `CLAUDE_CODE_OVERLOADED_RETRY_{BASE_DELAY,MAX_DELAY,MAX_WAIT}_MS` are still in the env-var table. Whether they still apply only to overloads cannot be read any more (see next row). | low |
| **Binary inspection** | 2.1.339 compiles the CLI ahead of time: the binary went from 401 MB to 287 MB and its readable JS is gone. `tengu_nankeen_kestrel` / `CLAUDE_CODE_NANKEEN_KESTREL` are still present, but their default cannot be read. | **yes**: the runbook's `strings` steps (coordinator Windows flag, capacity retries, `MCP_TASK_PLACEHOLDER`) need new wording or a different check |
| Sandbox | AOT start-up needs a stack of at least 540 KB. Linux can fail under `vm.overcommit_memory=2` or a `ulimit -d` below 7 GB. Credential stores are now read-denied by default (`claude-execution-sandbox.ts` sets no `credentials`). | medium: re-run `verify:claude:sandbox-live` and a container turn |

**Upstream asks re-checked:**
- `claude-agent-sdk-slash-command-terminal-flag.md`: still open. `SlashCommand`
  is unchanged.
- `claude-code-replaced-mcp-server-lingers.md`: no changelog entry. The probe
  needs to run on the new binary.
- Recovering pending MCP elicitations: still blocked. `sdk.mjs` still strips
  `pending_elicitation_requests`.

### Codex: 0.173.0 → 0.177.1

**Sources:**
- Release notes for each `rust-v0.174.0`…`rust-v0.177.1`, and the compare API
  for 0.177.0…0.177.1.
- Protocol regenerated for both versions and diffed.
- Upstream source at both tags (`features/src/lib.rs`, `request_user_input.rs`,
  `linux-sandbox/src/bwrap.rs`).
- `strings` on the 0.177.1 binary.

#### Changelog and bridge impact

**Generated protocol:**

| Measure | 0.173.0 | 0.177.1 | Change |
| --- | --- | --- | --- |
| TypeScript files | 802 | 817 | 15 added, 23 modified, 0 removed |
| JSON schema files | 332 | 333 | 1 added, 43 modified |
| Client requests | 110 | 110 | none |
| Server requests | | | none |
| Notifications | | | one added: `thread/sample/textDelta` (for `thread/sample`, which the bridge never calls) |

- **Byte-identical:** `ThreadItem`, `CodexErrorInfo`, `AskForApproval`,
  `SandboxMode`, `ReasoningEffort`, `WebSearchMode`, `TurnStartParams`,
  `UserInput`, and the params of `thread/start`, `resume`, `fork` and
  `turn/steer`.
- **Stop conditions:** `turn/start.clientUserMessageId` and
  `userMessage.clientId` are still present.

**Notable changed types:**
- **`Turn.clientTurnId`** (`string | null`, required) is added. No bridge code
  types against the generated `Turn`, but this is unconfirmed until
  typecheck runs.
- **`SpendControlLimitSnapshot`** gains `unit: "credit" | "usd"`, and `limit`
  may be `"unlimited"` with `remainingPercent` fixed at 100.
  `app-server/spend-control.ts` ignores the unit and would show an unlimited
  cap as "0% used". The fix is cosmetic.
- **Additive only:** `AgentMessageModeration.promptWellbeingResults`,
  `McpServerStatus.httpUrl`, `ConfigRequirements.allowedModelProviders`, new
  `PlanType` values, and dynamic-tool `outputSchema`.

**CLI changes:**
- **`-c` / `--config` is deprecated** (0.175.0). Unknown keys are now rejected.
  `app-server` skips the check. The `codex exec` helpers
  (`session-title-runners.ts`, `commands/agent-support.ts`) pass only listed
  legacy keys (checked against `legacy_fields.rs` at 0.177.1). All 21
  `DISABLED_CODEX_TITLE_FEATURES` still exist.
- **`codex cloud` and `codex apply` are removed.** Orkestrator uses neither.

#### New user-facing functionality

- **Approvals:**
  - Manual review is the default reviewer again (0.176.0).
  - MCP tool approvals can be scoped to the conversation (#65348).
- **Reasoning:** a reasoning-summary picker (Auto/Concise/Detailed/None), and
  `concurrent_reasoning_summaries` is now stable and on.
- **Sub-agents:**
  - Per-sub-agent service tiers.
  - On-demand sub-agent model lookup.
  - Parents can limit child environments.
  - A `stop_agent` tool (multi-agent v3).
- **Hooks:**
  - Plugins can declare hooks in `plugin.json` (0.175.0).
  - `UserPromptSubmit` hooks can report messages.
- **MCP:**
  - A legacy fallback when discovery fails (0.176.0).
  - Per-request auth for extension servers.
  - Hosts can turn off local MCP OAuth storage.
- **Usage:**
  - `/status` has tabbed usage and rate-limit views.
  - Gateway and custom-provider spend is reported in account rate limits, in
    USD.
- **Compaction:**
  - Steers queued during auto-compaction reach the next request (0.177.0).
  - Token usage is restored after a paginated resume.
- **Other:**
  - Caller-supplied turn IDs in notifications and history.
  - Archived-chat restore.
  - `codex exec --json` reports message phases and sub-agent creation.
  - Under development and off: the `config_tools` feature (the model proposes
    effort and sub-agent limit changes).
- **Feature registry:**
  - Became stable and on: `model_catalog_lookup`, `defer_goal_tools`,
    `defer_async_user_messaging`, `omit_skill_descriptions` and others.
  - Removed: `skill_search`.
  - Every switch the bridge sets is unchanged: `incremental_tools*`, `goals`,
    `default_mode_request_user_input`, `mcp_2026_07_28` and
    `local_thread_store_compression`.

#### Runbook risks

| Check | Finding | Trips? |
| --- | --- | --- |
| Generated protocol churn | The new notification must join the ignore list in `bridges/codex-bridge/src/app-server/event-reducer.ts`, or `event-reducer.test.ts` fails | **yes** (small) |
| `live-request-user-input.test.ts` | 0.177.1 registers `request_user_input` as namespaced `message_user.request_user_input` and defers loading it (#65952). The test's scripted loopback model calls the plain name. This is inferred from source and was not run. | **likely** |
| State layout | One new database, `turn_metadata_1.sqlite`, a cache under the sqlite home. It is already covered by `CODEX_SQLITE_HOME` and the `.codex/*.sqlite*` selection. Every previous name is still present. | no; record the trace |
| OAuth access-only probe | Not run. Token-refresh refactors (#63332, #63808) do not mention the refresh window. | unknown; run `codex-access-only-auth-probe.ts` |
| Capacity | `CodexErrorInfo` is identical, and both messages in `sessions/capacity-retry.ts` are in the binary verbatim | no |
| D9 network lock | `WebSearchMode` is unchanged. Search MCP routing is now opt-in (`useSearchMcp`, which the bridge does not send). | probably not; `live-network-lock.test.ts` must run |
| D4 (`sleep` in summaries) | Background terminals now stop gracefully on Unix (#66235) | unknown; live coordinator suite |
| Linux bubblewrap | `bwrap.rs` was substantially reworked (mask logic, synthetic-mount sealing, symlinks) | **medium**: re-run `live-contract`, `live-refused-calls` and `live-coordinator-skills` on Linux |
| Rollout context fragments | New framing tags `<model_catalog_change>`, `<developer_instructions>`, `<filesystem>`; `<special_cases>` and `<untitled>` removed | check `CODEX_CONTEXT_FRAGMENTS`; `live-resume-context` should catch it |
| `codex-code-mode-host` | Still a separate companion, published for all four targets | refresh its digests |

### OpenCode 2.x: 2.4.4 → 2.5.1

**Sources:**
- npm `time`.
- GitHub releases v2.4.5–v2.5.1 of anomalyco/opencode.
- `git diff v2.4.4 v2.5.1` (`packages/schema/src/config/flag.ts`,
  `packages/protocol/openapi.json`, `packages/core/src/plugin/provider/`).
- `strings` on `@opencode/cli-linux-x64@2.5.1`.

#### Changelog and backend impact

- **Flags (`OPENCODE2_FLAGS`, `apps/backend/src/core/opencode2/server.ts:115`):**
  - **Removed upstream:** `mcp_resilience` (now always on, #67926) and
    `google_ai_plan` (#69307). Google AI Ultra sign-in is now on by default,
    so our `-google_ai_plan` no longer turns it off. Both names should leave
    the list. Whether 2.5.1 refuses an unknown flag name is unconfirmed.
  - **Added, off unless named:** `model_promotions`, `codemode_repl`,
    `litellm`, `identities`, `rich_media`, `mcp_apps`, `env_secrets`.
  - **`model_speeds`:** the 2.4.6 notes say it was removed, but it is still in
    the 2.5.1 registry as opt-in. Our `-model_speeds` is harmless.
- **Routes:** none removed, eleven added, including
  `session/{id}/context/{raw,usage}`, `automation/{id}/run` and
  `mcp/{server}/app/{call,resource}`.
- **Events:** every event the client reads is byte-identical, including
  `experimental.job.updated`, `Session.Info` and the `Session.Message.*`
  shapes. The event-stream heartbeat is still 15 s (`stream-silence.ts`).
- **Behaviour changes to re-check live:**
  - Declining a permission now ends the turn as a user stop (#68079). This
    touches opencode2 `interactions.ts` and `permissions.ts`.
  - A duplicate permission id now answers 409 (#68073).
  - Deleting or moving a session cancels its pending prompts.

#### New user-facing functionality

- **MCP:**
  - Dropped servers reconnect on the next call.
  - Remote servers on the 2026-07-28 revision share one connection
    (`pool: false` opts out).
  - MCP Apps (`mcp_apps`, off).
- **Fork and revert:**
  - Both start from the instruction state at their boundary, which keeps the
    prompt cache (2.5.0).
  - Revert cuts at the message's position (2.5.1).
- **Context:** experimental `context/usage` and `context/raw` routes.
- **Errors:**
  - Claude-plan limits are reported as quota errors with a reset time (2.5.1).
  - OpenCode Go 403s are classified as `provider.go-access`.
- **Media:** older inline media is trimmed when a provider rejects an
  oversized payload.
- **Providers:** LiteLLM (flagged), Google AI Ultra (default on) and Copilot
  Auto tiers.

#### Runbook risks

| Check | Finding | Trips? |
| --- | --- | --- |
| State layout | `database-path.ts` has no diff. The `OPENCODE_DB ?? …opencode.db` rule is in the binary. Seven new migrations sit in the same database, and `snapshot/` is unchanged. | no; record the trace |
| OAuth rotation | Copilot still stores `refresh: access` with `expires: 0`. The two new logins both rotate: LiteLLM ("a refresh token works once"), and Google AI Plan, which stores `refresh_token ?? old`. No list change. **Unconfirmed:** Google AI Plan keeps a DPoP private key in `metadata.dpopKey`, and the access-only container copy keeps every field except `refresh`, so that key would reach containers. | **decision** (see D3) |
| Capacity | No Orkestrator retry for 2.x | no |
| Coordinator | The new `cancel`/`classify` tools are gated on `full_codemode` (off); `request_secret` on `env_secrets` (off) | no |

### Cursor: `@cursor/sdk` 1.5.3 → 1.5.7

**Sources:**
- Tarball diffs of 1.5.3 against 1.5.7 (typings and `dist/bundled/index.js`).
- The vendor changelog at `docs.grok.com/build/agents-window/sdk/changelog`
  (the README's `cursor.com/docs/release-notes/sdk` link redirects there). Its
  newest entry is 1.5.4; **1.5.5–1.5.7 have no published notes**, so what is
  said about them comes from the bundle diff.

#### Changelog and bridge impact

- **The diagnostics seam breaks** (`patches/@cursor%2Fsdk@1.5.3.patch`, root
  `patchedDependencies`,
  `bridges/cursor-bridge/src/sdk-diagnostics.test.ts:86-97`). The new
  minified bindings:

  | Binding | 1.5.3 | 1.5.7 |
  | --- | --- | --- |
  | Stall detector | `D_t` | `H6t` |
  | Lazy initializer | `Pje` | `EQe` |
  | Controller | `N_t` | `F6t` |

  - The controller gains `ranToolCalls` and a five-argument constructor.
  - `execute` no longer contains
    `for await(let a of o)await this.clientStream.write(a)`, so the test's
    `awaitedWrite` regex fails. It now dispatches three ways:
    - **`runUnrecorded`:** a `while (!aborted)` loop that awaits each write.
    - **`runRecorded`:** a detached `for(;;)` that awaits each write while not
      aborted, but keeps recording responses without writing them after an
      abort or a write error.
    - **Replay and follow:** these answer from recorded messages and never call
      `controlledExecManager.handle`.
  - **Still true:** each write completes before the next response is pulled,
    on both the recorded and unrecorded paths. The hook, which wraps `run` and
    swaps `controlledExecManager`, still applies.
  - **No longer true:** "executing" no longer always means a write happened,
    and replayed calls are not observed.
  - **Default path:** local runs set `replayRanToolCallsOnRetry`, so the
    recorded path is the normal one (matching the 1.5.4 note "Built-in tool
    results are reused after a stalled connection").
  - **Still to update:** the test regex and comments, and the comment near
    `sdk-diagnostics.ts:256`.
- **Typings:** nothing the bridge uses is removed or renamed.
  - Unchanged: `messages.d.ts`, the `InteractionUpdate` union,
    `SteerAckOutcome`, `ModelListItem` and `ModelSelection`.
  - `apiKey` widens to `string | CursorCredentialProvider`.
- **1.5.4 breaking notes:**
  - Side-effecting local tools start after the model finishes its step.
  - Parent `AGENTS.md` files load by default with extra `dirs`
    (`local.loadParentRules: false` opts out).
  - Sandboxed stdio MCP servers no longer inherit `CURSOR_API_KEY` and its
    siblings.
  - On Linux, sandboxed commands with network off reach only their own
    sockets.
- **Undocumented (bundle diff): goal continuation is no longer server-gated.**
  `agent_goal_continuation` is gone, and `createLocalGoalContinuation` dropped
  `isEnabled`, so an ACTIVE Cursor goal now always continues. The runbook's
  1.5.3 note and the Goals note in `bridges/cursor-bridge/AGENTS.md` need
  updating.

#### New user-facing functionality

- **`agent.resumeTurn(options?)`** (1.5.4): continues an interrupted local turn
  without resending the prompt. It has typed refusal codes, a retryable
  `agent_busy` and `RunRecord.resume`.
- **`send({ limits: { maxSteps, maxOutputTokens } })`** (1.5.4): a run cap
  that ends with `RunLimitReachedError`. It needs account access.
- **`send({ outputSchema })`** (undocumented): native structured output
  (`RunResult.structuredOutput`). Local agents only, and only Claude, GPT and
  Grok models.
- **`onMcpElicitation`** (undocumented): a handler on agent and send options
  for URL-mode MCP elicitation.
- **MCP skills:** `mcpServers[].skills: "auto" | "approve" | "disabled"`.
- **Rotating tokens:** `CursorCredentialProvider`.
- **Streams:** repeated identical `running` tool-call events are dropped.
  `onDelta` still gets every raw update.

#### Runbook risks

| Check | Finding | Trips? |
| --- | --- | --- |
| Patched bundle bindings | See above | **yes** |
| State layout | `getDefaultSdkStateRoot` has the same logic (refactored). The JSONL store files are unchanged, and the bridge configures `JsonlLocalAgentStore` itself (`sdk-runtime.ts:45`). | no |
| JSONL run-events rewrite (`docs/upstream-issues/cursor-sdk-jsonl-run-events-append-rewrites-file.md`) | `runEvents.append` still rewrites the whole file | still open; keep `run-event-log.ts` |
| `askQuestion` answer API (0007 task 7) | Still a bare `ToolName`, still answered `rejected` | still blocked |
| Capacity error | Still none named. The new errors are `RunLimitReachedError`, `LlmGatewayCredentialError`, `McpSessionRecoveryError` and two plugin-git errors. | no |
| Coordinator D6 | `LocalAgentOptions` gains `onMcpElicitation`, which is not a tool approval. Still no approval callback. | no (tier stays) |
| Max-mode rule | `ModelListItem` is unchanged; the rule itself was not re-read | unverified |

### Grok Build 1.x: 1.0.100 → 1.0.106

**Sources:**
- The channel pointers.
- `strings` diff of the two linux-x86_64 binaries, including the embedded user
  guide (28 chapters in both).
- The 1.0.100 download matches the manifest's SHA.

#### Changelog and bridge impact

- **Flags:** none removed or renamed. `--always-approve`,
  `--disable-web-search` (same help text), `agent --no-leader`, `--sandbox`,
  `--storage-mode`, `--reasoning-effort` and `--permission-mode` are all
  present.
- **`x.ai/*` methods:** every one the ACP bridge uses is still present:
  - `session/fork` and its params
  - `rewind/points`, `interject`
  - `mcp/elicit`, `mcp/server_status`, `servers_updated`
  - `session_notification`, `sessions/changed`, `closeOutcome`
  - `task_backgrounded` / `task_completed`
  - `session/setup`, `ask_user_question`, `exit_plan_mode`
  - `models/update`, `folderTrust`
- **New `x.ai/*` methods seen:** `x.ai/continue`, `x.ai/share_session` and
  `x.ai/unify/subscription`, probably TUI/daemon-only (unverified).
- **Environment and capacity text:** the overload sentences matched by
  `GROK_OVERLOADED_RPC_ERROR` (`bridges/acp-bridge/src/acp-prompt.ts`), the
  cancellation categories, `costUsdTicks` and its siblings, and every policy
  env var the bridge sets are unchanged.

#### New user-facing functionality

Almost all of it is "daemon route only" and off by default. The ACP bridge uses
`agent stdio`, so none of it reaches Orkestrator today:
- a history tree (`/tree`)
- custom keybindings
- resume of a cut-off turn (`features.resume_cut_off_turn`)
- a SuperGrok subscription route, with a new token file
  `~/.grok/auth-xai-subscription-token.json`
- `ui.follow_up_behavior` (queue/steer) and `ui.double_escape`
- `network.http_compatibility`
- Linux `/proc` protection

The guide now documents `--permission-mode acceptEdits` on `agent stdio`, but
says only the daemon route applies it.

#### Runbook risks

| Check | Finding | Trips? |
| --- | --- | --- |
| Argv contract | Flags and help are unchanged. The `timeout 6` liveness probes were not run (they execute the binary). | low; run the probes |
| Declared vs actual | Not probed (needs `initialize`); nothing suggests a change | run the signed-out probe |
| State layout | The "Storage Layout" chapter is unchanged. The new token file is a credential (Drop). | no |
| OAuth | The SuperGrok route token is daemon-only and off | watch item |
| Capacity sentences | Verbatim | no |
| Coordinator D8 | Still no fetch-only switch; `open_page` and `GROK_WEB_FETCH` are unchanged | no (probes not due) |
| MCP editor (`verify:grok:mcp-live`) | `headers_helper` mentions grew from 56 to 71 | re-run |
| Never-trust switch (`docs/upstream-issues/grok-never-trust-switch.md`) | Still absent; `GROK_FOLDER_TRUST` is the only trust variable | still blocked |
| 1.x vs 2.0 | 1.x still advancing | not triggered |

### Antigravity: 1.5.23 → 1.5.29

**Sources:** GitHub release notes 1.5.24–1.5.29, cross-checked with `strings`
on the 1.5.23 and 1.5.29 linux_x64 binaries.

#### Changelog and bridge impact

- **1.5.25:**
  - `agentCapabilities._meta.antigravity.autoReview` is advertised, and
    auto-review metadata is attached to `tool_call` and
    `session/request_permission` in auto and accept-edits modes.
  - User and workspace `PreToolUse` hooks now fail **open** on errors.
  - `CLI_GRAPHICS` is renamed `AGY_CLI_GRAPHICS`.
- **1.5.26:**
  - **Client MCP servers now load lazily through `call_mcp_tool` by default.**
    Eager loading is opt-in through `_meta.antigravity.eagerMcpServers`,
    `forceAllToolsEager` or per-tool `_meta["antigravity/alwaysLoad"]`. The
    bridge sends none of these.
  - `mcpCapabilities.http` now works in single-process mode.
  - Client MCP credentials are no longer persisted into saved conversations.
- **1.5.27:** `promptCapabilities.audio` is advertised. Inline audio and
  embedded `audio/*`, `video/*` and `application/pdf` resources are accepted.
- **1.5.28:**
  - **Per-turn fork:** a step-keyed `messageId` on `agent_message_chunk` /
    `agent_thought_chunk`, honoured by `session/fork` through
    `_meta.jetbrains.air.fork.messageId`.
  - `agy acp` no longer auto-resumes unrelated conversations at start-up (this
    used to race `session/resume`).
  - New `agy login` / `logout` subcommands (`--status`).
  - `NON_RETRYABLE_QUOTA_EXCEEDED` fails fast.
- **1.5.29:** fixes only. `mcp_config.json` is now written `0600`.

#### New user-facing functionality

- Per-message fork.
- Audio, video and PDF prompts (to-do
  [8368](../todo/agent-engines/8368-antigravity-pdf-attachments.md)).
- Auto-review metadata.
- Usage and quota indicators (to-do
  [8366](../todo/agent-engines/8366-antigravity-account-quota.md)).
- `agy login --status`, which could simplify the sign-in check in
  `apps/backend/src/core/agent-sign-ins.ts`.

#### Runbook risks

- **Lazy MCP tools: likely to trip** the signed-in "first-prompt Orkestrator
  tool call" check (to-do
  [8320](../todo/agent-engines/8320-antigravity-live-qualification.md)).
  Recommendation: send `eagerMcpServers` for the Orkestrator server from
  `bridges/acp-bridge`.
- **Declared vs actual:** `initialize` now adds `audio` and `autoReview` (from
  the notes; not probed). The bridge refuses media an agent does not declare
  unless it supports it, so check `prompt-attachments.ts`.
- **Hooks failing open:** matters only if a policy relies on agy hooks. This
  was not checked.
- **State layout:** nothing to re-trace beyond bumping
  `PROVIDER_STATE_TRACED_VERSIONS.antigravity`.

### Pi: 1.8.0 → 1.9.1

**Sources:**
- Each tarball's `CHANGELOG.md`.
- `packages/{ai,agent,coding-agent}/CHANGELOG.md` at tag v1.10.0.
- `.d.ts` diffs and a diff of the bundled docs.

#### Changelog and bridge impact

- **No breaking change in 1.9.0 or 1.9.1.**
- **Unchanged:**
  - `pi-agent-core` types; `AgentSessionEvent` (only a private
    `_promptModel` was added).
  - `agent_settled.aborted` and the `durationMs` fields.
  - `dist/core/session-manager.js` is byte-identical, and
    `CURRENT_SESSION_VERSION` is still 3.
  - `translate.ts` and `tool-rendering.ts` need nothing.
- **Additive:**
  - `ToolInfo.outputSchema`.
  - Optional model `rank` and `label`.
  - `SystemPromptModel`.
  - A `radiusIntroShown` setting (interactive mode only).
  - The codemode `inlineBudget` default goes to 0 (codemode is CLI-only for
    us).
- **The root patch carries over.**
  `patches/@earendil-works%2Fpi-coding-agent@1.8.0.patch` dry-runs cleanly on
  1.9.1 (offset +12) and is still needed, because `navigateTree` and
  `branchWithSummary` are unchanged. It must be renamed for the new version.
- **1.9.1 behaviour change:** the system prompt gains a `model` section that
  follows model switches.
- **1.10.0, if it is chosen once released:** the one breaking change is
  codemode-only (`reachesTools` returns `[]`). It also adds
  `registerPendingNamespace` to `ExtensionAPI`.

#### New user-facing functionality

- **Google AI Ultra** login (`/login google-ai-ultra`) with Gemini 4 models on
  a new `google-interactions` API (1.9.0).
- **Radius** memberships; its default is now `deepseek-v4.1-flash`, and the
  `balanced` virtual model is gone (1.9.1).
- **Ranked and labelled** model lists.
- **In 1.10.0:** GPT-6.3 Astra, and a `claudeCodeToolNames` option for
  Anthropic OAuth.
- **Nothing new in:** session events, approvals, branches, background tasks or
  skills.
- **Bounded session listing:** none. `docs/upstream-issues/pi-bounded-session-listing.md`
  and to-do 5980 task 2 stay blocked.

#### Runbook risks

| Check | Finding | Trips? |
| --- | --- | --- |
| Version-drift lockstep | All at 1.9.1 is coherent. Do not mix in 1.10.0 `pi-ai`/`pi-agent-core`: `pi-coding-agent` 1.9.1 pins 1.9.1 exactly. | only if mixed |
| **OAuth rotation** | `google-ai-ultra` is the one new file in `pi-ai/dist/auth/oauth/` (ten providers now; every other file is unchanged apart from `load.js`). Its refresh keeps the stored refresh token, so by the runbook's rule it is **non-rotating**. But the token is DPoP-bound to a private key stored in `auth.json` (`dpopKey`). Listing it as non-rotating would ship a private key plus a refresh token into containers, and a container refresh also needs `oauth2.googleapis.com`, which is not in Pi's allowlist. `restrictProviderAuthEntries` already copies `dpopKey` into the access-only entry. | **decision** (D3) |
| Thinking levels | `getSupportedThinkingLevels` is identical in 1.8.0, 1.9.1 and 1.10.0 | no |
| ChatGPT-login default model | Unchanged at 1.9.1. At 1.10.0, Astra becomes the newest `openai-codex` id and the order in `models.test.ts` shifts. | no / low |
| State layout | `sessions.md` and `environment-variables.md` are byte-identical | no |
| Project-extension loading | `excludeConfiguredPackages` still works | no |

### Shared dependencies

**`@agentclientprotocol/sdk` 2.15.0** (schema v1.35 → v1.38.0). This is
additive only, and the 17 types `bridges/acp-bridge` imports are
byte-identical.
- **New stable methods:**
  - `auth/status`, `auth/status_update`, and the capability
    `agentCapabilities.auth.status`.
  - `session/set_title` and `sessionCapabilities.title`.
  - The `speed` config-option category, which `session-config.ts` already
    handles.
- **New unstable methods:**
  - `quota/status` and `quota/status_update`.
  - `session/rewind` by `cursorId` and `session_rewound`.
  - Error codes `-32003` and `-32004`.
- **Not used by either agent:** neither Grok 1.0.106 nor agy 1.5.29 names any
  of these methods.

**`@modelcontextprotocol/client` and `/server` 2.5.0.**
- **No breaking API change:**
  - New: the experimental extensions API, opt-in OpenTelemetry, a `logger`
    option, typed `ToolCallback<In, Out>`, and the OAuth option
    `skipOfflineAccessConsentPrompt`.
  - Unchanged: `/node` 2.1.2's peer range accepts 2.5.0.
- **Things to watch:**
  - A new runtime dependency, `@opentelemetry/api ~1.9.0`. The lockfile has
    1.10.0, so expect a second copy.
  - Rebuild and vendor the cursor and pi bridges, because of bundling changes.
  - A `structuredContent` result with no `content` now gets a JSON text block.
    Every tool result here sets `content`.

**`gh` 2.107.0.**
- **New:** `pr review --attach` and SHA-256 repo options.
- **Auth:** checks credential storage before a token refresh, and warns when an
  expiring token cannot be refreshed.
- **Unchanged:** none of the commands Orkestrator runs changed (`auth
  token/setup-git/login`, `pr create/view/edit/diff`, `api`, `run`).
- **Where it is pinned:** only in `manifest.ts` (not in the Dockerfile).
- **Risk:** low.

## Cross-provider normalisation

### Capabilities found and where they would map

The shared abstractions named here are:
- **Composer and capabilities:** `NativeAgentCapabilities` and
  `NativeAgentComposerState` (`packages/protocol/src/native-agent.ts`).
- **Approval modes:** `NATIVE_AGENT_APPROVAL_MODE_KINDS`.
- **Usage:** `NativeAgentContextUsage` and `NativeAgentAccountUsageWindow`.
- **Prompt body:** the `outputSchema` field
  (`apps/backend/src/core/http-bridge/prompt-body.ts`).
- **Interactions:** the interaction kinds.
- **Recovery:** `NativeAgentRecoverableDispatch`.
- **Fork:** `NativeAgentTurnBoundary.forkable`.
- **Agent Capabilities support matrix:** `capability-resources-support.ts`.

| # | Capability | Providers that support it (new in **bold**) | Shared abstraction today | Exists? | Recommendation |
| --- | --- | --- | --- | --- | --- |
| 1 | Native structured output | Claude (`outputFormat`), Codex (`outputSchema`), **Cursor** (`send({outputSchema})`, Claude/GPT/Grok models only). Pi and ACP emulate it. | Prompt-body `outputSchema` | yes | **Expose through the existing abstraction.** The Cursor bridge already reads `outputSchema` (`bridges/cursor-bridge/src/http.ts:1059`) and handles it itself. Hand it to the SDK when the selected model qualifies, and keep the current path as the fallback. No protocol change. |
| 2 | URL-mode MCP elicitation | Claude, Codex, Grok, Antigravity (all `mcp-url`), **Cursor** (`onMcpElicitation`, undocumented) | Interaction kind `mcp-url` | yes | **Expose through the existing abstraction:** add `mcp-url` to Cursor's `interactions.kinds`. Wait for qualification, since the hook is undocumented. |
| 3 | Resume an interrupted turn without resending | **Cursor** (`agent.resumeTurn`); Grok `resume_cut_off_turn` is daemon-only | Dispatch recovery (`NativeAgentRecoverableDispatch`, `dispatch-outcome-lost`) | yes | **Bridge-internal use of the existing abstraction.** Use `resumeTurn` in the Cursor bridge's recovery of an interrupted run. Add no new shared action: one provider, and the user-facing outcome (the turn completes) already exists. |
| 4 | Account quota and spend in USD or credits, including unlimited caps | Codex (**USD/credit units, unlimited**), Antigravity (**usage indicators**, to-do 8366), OpenCode (**Claude-plan quota errors with reset time**), Claude (`five_hour_line_reached` in 0.3.346, not yet a target), ACP (**unstable `quota/status`**) | `NativeAgentAccountUsageWindow`, `rateLimits`, `credits` | partly | **Extend the existing abstraction** with an optional unit (`usd`/`credit`/`percent`) and an `unlimited` flag on the account window, used first by Codex `spend-control.ts`, then Antigravity (8366). Map OpenCode's quota error with reset time onto the existing runtime notice. Leave ACP `quota/status` until an agent advertises it. |
| 5 | Fork from a specific message | Claude (`resumeSessionAt`+`forkSession`, **now works across compactions**), Grok (`_x.ai/session/fork` `targetPromptIndex`), Codex (`thread/fork`), Pi (branches), OpenCode (**fork keeps the prompt cache**), **Antigravity** (`_meta.jetbrains.air.fork.messageId`) | `capabilities.fork`, `NativeAgentTurnBoundary.forkable` | yes | **Expose through the existing abstraction.** Antigravity's per-turn fork maps onto `turnBoundaries[].forkable`. It is a vendor `_meta` key, so qualify it signed in first (`acp-fork.ts`). |
| 6 | Context-usage breakdown | Claude (categories), Codex, **OpenCode** (experimental `session/{id}/context/usage`) | `NativeAgentContextUsage.contextCategories` | yes | **Expose through the existing abstraction** once the OpenCode route is no longer experimental, or behind a qualification. The ids map onto `NATIVE_AGENT_CONTEXT_CATEGORY_IDS`. |
| 7 | Audio, video and PDF attachments | Claude (PDF through the Messages API), **Antigravity** (audio, video, PDF), OpenCode (`rich_media` flag, off) | `capabilities.attachments {files, images}` | partly | **Leave for now.** PDF is already handled per provider (8368). Add an `attachments.audio` field only when a second provider qualifies audio. Recording `audio` in Antigravity's declared capabilities costs nothing. |
| 8 | Sign-in status | Every provider through its own check; **ACP stable `auth/status`**; **`agy login --status`** | `NativeAgentAuthStatus`, `NativeAgentReadiness` | yes | **Expose through the existing abstraction** when an ACP agent advertises `agentCapabilities.auth.status` (neither does today). `agy login --status` can replace the current Antigravity probe in `agent-sign-ins.ts`. |
| 9 | Auto-review approvals | Claude (`auto`; **`askWhenAutoModeCannotCheck`**), Codex (`auto-review` reviewer, **default reverted to user**), **Antigravity** (`autoReview` metadata) | Approval mode kind `auto-review` | yes | **Expose through the existing abstraction.** For Claude, set `askWhenAutoModeCannotCheck` in the bridge (D2), so unchecked actions become the existing approval cards rather than errors. For Antigravity, show the auto-review provenance on the existing card (`source` on the interaction request). |
| 10 | Lazy or deferred MCP tool loading | Claude (deferred tools), Codex (deferred tools, `useSearchMcp`), **Antigravity** (lazy by default), **Cursor** (`mcpServers[].skills`) | `deferred-mcp-tools` context category only | n/a | **Bridge-level, no shared shape.** Keep the Orkestrator MCP server eager everywhere (Antigravity: `eagerMcpServers`). It is not a user control. |
| 11 | Run limits (steps, output tokens) | **Cursor** (`send({limits})`, needs account access); Claude `maxTurns` exists but is not exposed | none | no | **Leave unexposed.** No product need, one new provider, and an account-gated feature. |
| 12 | Plugin-declared hooks | Claude (plugins), **Codex** (`plugin.json` hooks) | Agent Capabilities support matrix ("Hooks") | yes | **Leave unexposed for now.** Standalone hooks are never installed, by policy. Codex plugin hooks would arrive inside an approved Codex plugin, so re-qualify the Codex plugin row of the support matrix after the bump. |
| 13 | Reasoning-summary verbosity | **Codex** (Auto/Concise/Detailed/None) | `AgentModelParameter` (generic per-model control) | yes | **Optional, through the existing generic parameter** if wanted. Codex-only, so no new shared shape. Low value. |
| 14 | Session titles from the host | **ACP `session/set_title`** | Backend title service | yes | **Leave.** Titles are generated by the backend, and no agent advertises it. |
| 15 | History tree, keybindings, SuperGrok route, cut-off resume | **Grok** (daemon route only) | `actions.branches` (Pi) | yes | **Leave unexposed.** Not reachable over `agent stdio`; revisit with Grok 2.0. |
| 16 | Model rank and label | **Pi** | `AgentModel.label`, catalogue order | yes | **Bridge-internal:** use Pi's label and sort by rank in `models.ts`. |

### Shared credential concern (not a feature)

**Google AI Ultra** arrived in both Pi 1.9.0 (`google-ai-ultra`) and OpenCode
2.5.x (`google_ai_plan`, now default-on). In both, the refresh token is bound
to a DPoP private key stored beside it.

Normalise this once, in `packages/protocol/src/login-snapshots.ts` and
`restrict_imported_login` in `docker/entrypoint.sh`:
- keep the provider **access-only**, so it is not added to
  `NON_ROTATING_OAUTH_PROVIDERS`;
- strip `dpopKey` (Pi) and `metadata.dpopKey` (OpenCode) from the container
  copy.

This gives about an hour of access in a container and ships no private key.
See D3.

## Decisions the bumps need

**D1. Claude account-switch refusal (2.1.339+).** The new CLI stops
`claude -p` from continuing another account's session.

| Option | Pros | Cons |
| --- | --- | --- |
| Set `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` (or pass `--allow-account-switch`) in the bridge's CLI environment **(recommended)** | Keeps automatic account switching working | Opts out of an upstream safety prompt, which Orkestrator's own account switching already replaces |
| Hold the CLI at 2.1.335 | No behaviour change | Blocks every later Claude fix |
| Leave it | No code change | Likely breaks account failover in production |

Whether SDK stream-json runs are covered is unconfirmed. Prove it with fake
logins (`verify:accounts:resend-live`) before deciding.

**D2. Claude `askWhenAutoModeCannotCheck`.**

| Option | Pros | Cons |
| --- | --- | --- |
| Turn it on when the session is in `auto` mode **(recommended)** | An unchecked action becomes an approval card instead of an `is_error` turn (0.3.337) | More cards in auto mode |
| Set `CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR=1` | Restores the old behaviour | Silently runs actions the classifier could not check |
| Leave both unset | No change | Auto-mode turns end with an error |

**D3. Google AI Ultra login in containers (Pi and OpenCode).**

| Option | Pros | Cons |
| --- | --- | --- |
| Access-only, with `dpopKey` stripped **(recommended)** | Ships no private key | A container session lasts about an hour before it needs the host to refresh |
| List it as non-rotating | Long-lived container sessions | Ships a private key and a refresh token; needs `oauth2.googleapis.com` in the allowlist |
| Hide the provider in managed launches | Simplest | Removes a provider the user may have |

**D4. Pi target.**

| Option | Pros | Cons |
| --- | --- | --- |
| 1.9.1 now **(recommended)** | The only set where the SDK and the bundle match | Misses 1.10.0's model additions |
| Wait for the 1.10.0 GitHub release with all four bundles | Gets GPT-6.3 Astra | Needs the `models.test.ts` ordering check; the release date is unknown |

## Proposed work breakdown

### How to split the changes

**Rollback unit.** The runbook says "one reviewable change per provider"
([Rollback](../development/upgrade-agents.md#rollback)). The repository also
asks for as few pipelines as possible.

**Conflicts.** Every bump touches the same shared files:
`packages/toolchain/src/manifest.ts`, `docker/Dockerfile`,
`PROVIDER_STATE_TRACED_VERSIONS` in
`apps/backend/src/core/containers/state-layout.ts`, `upgrade-agents.md`,
`native-agent-commands.md` and `bun.lock`. Parallel branches would conflict, so
run the pipelines in sequence.

**Proposal.** Three pipelines, one commit per provider inside each, so any
single provider can still be reverted.

| Order | Pipeline | Contents (one commit each) | Main files beyond the shared set | Needs |
| --- | --- | --- | --- | --- |
| 1 | **No-decision bumps** | (a) Codex 0.177.1. (b) ACP SDK 2.15.0, Grok 1.0.106 and Antigravity 1.5.29. (c) `gh` 2.107.0. | (a) `bridges/codex-bridge/src/app-server/generated/**`, `event-reducer.ts` ignore list, `live-request-user-input.test.ts` fixture (namespaced tool), `app-server/spend-control.ts` (unit, unlimited), `CODEX_CONTEXT_FRAGMENTS` if needed, code-mode-host digests. (b) `bridges/acp-bridge/package.json`, the `eagerMcpServers` meta for the Orkestrator server, Antigravity `audio` noted in capabilities, `GROK_SHA`/agy digests. (c) manifest only. | nothing |
| 2 | **Claude** | Agent SDK 0.3.341, CLI 2.1.341, Anthropic SDK 1.20.0 | `bridges/claude-bridge/package.json` and its `bun.lock`; `session-manager-prompt-handlers/result.ts` (`org_signin_ended`); `session-manager-task-records.ts` (`unfinished_at_resume`); `claude-query-config.ts` (D1, D2); runbook rewording of the `strings` checks for the AOT binary; the sandbox start-up limits in the container | D1, D2 |
| 3 | **Cursor, Pi, OpenCode, MCP** | (a) MCP client/server 2.5.0. (b) Cursor 1.5.7. (c) Pi 1.9.1. (d) OpenCode 2.5.1. (e) Google AI Ultra login handling. | (a) backend, cursor-bridge and pi-bridge `package.json`. (b) the regenerated `patches/@cursor%2Fsdk@1.5.7.patch` and its registration, `sdk-diagnostics.test.ts` and `sdk-diagnostics.ts` (new bindings `H6t`/`EQe`/`F6t`, three-way `execute`), the Goals note in `bridges/cursor-bridge/AGENTS.md`. (c) `bridges/pi-bridge/package.json`, the renamed Pi patch, the Pi digests. (d) `OPENCODE2_FLAGS` in `apps/backend/src/core/opencode2/server.ts` and `server.test.ts`. (e) `login-snapshots.ts`, `docker/entrypoint.sh`, `restrictProviderAuthEntries` | D3, D4 |

**Why this order:**
- Pipeline 1 is ready now and the lowest risk.
- Claude waits on D1 and D2, and its account-switch change is the one most
  likely to hurt production.
- Pipeline 3 waits on D3 (and D4 if 1.10.0 is wanted). It also groups the
  bridges that `@modelcontextprotocol/client` 2.5.0 touches.

**In every commit**, per the runbook:
- artifact records refreshed with
  `verify-toolchain-artifacts.ts --emit --tool=<name>`;
- the state-layout re-trace recorded;
- the OAuth and capacity checks;
- the provider-replay corpus;
- the `rg` sweep for old version literals.

### Capability work after the bumps

These follow pipeline 3, in this order, and can be one pipeline:
1. **Cursor native `outputSchema` and `mcp-url` elicitation** (rows 1 and 2):
   the existing abstractions, Cursor bridge only.
2. **Account-window units and unlimited caps** (row 4): one optional field in
   `NativeAgentAccountUsageWindow`, used by Codex. Antigravity follows in
   to-do 8366.
3. **Cursor `resumeTurn` in run recovery** (row 3).
4. **Antigravity per-message fork** (row 5) and the `agy login --status`
   sign-in probe (row 8).
5. **OpenCode context-usage categories** (row 6), when the route stops being
   experimental.

Rows 7 and 11–16 stay unexposed for the reasons in the table.

## Needs a login or billed turns (manual-test checklist)

None of these were run. Each is a checklist item naming the bump.

- **Slash-command re-qualification** for every provider whose pin moves, and
  the CLI `live-session` scenario per provider. This is mandatory per the
  runbook.
- **`test:agent:goals --credential-source <platform>`** for each bumped
  provider (real model calls). For Cursor, also confirm that the now
  ungated goal continuation behaves.
- **Claude:** D1's account-switch behaviour on two real accounts, unless the
  fake-login proof settles it.
- **Antigravity:** the first-prompt Orkestrator tool call under lazy MCP
  (8320); per-message fork; audio and PDF reading (8368).
- **OpenCode:** that declining a permission ends the turn (#68079), and how
  the shared card copes.
- **Cursor:** `resumeTurn`, native `outputSchema` and `onMcpElicitation`.
  These are billed turns, and `limits` needs account access.
- **Pi:** a Google AI Ultra login, only if D3 keeps the provider. The Pi
  slash-command probe uses the host login.
- **Grok:** no new signed-in check beyond slash commands.

The signed-out initialize probe, the argv `timeout` probes and
`verify:grok:mcp-live` are credential-free, so an agent can run them.

**Credential-free, but not run here** (they execute the pinned binaries;
agent work in the bump pipelines):
- `claude-host-refresh-trigger-probe.ts`
- `codex-access-only-auth-probe.ts`
- `verify:claude:sandbox-live`
- the Codex Linux bubblewrap live suites
- `live-network-lock.test.ts`
- `live-request-user-input.test.ts`
- the Grok argv and `initialize` probes
- `verify:grok:mcp-live`
- `mise run docker:build` and the final-image smoke
