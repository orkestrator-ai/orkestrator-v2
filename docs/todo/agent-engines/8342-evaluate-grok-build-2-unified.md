# Evaluate Grok Build 2.0 "unified"

## Task analysis

Analysed 2026-12-06 against `main` at `5124c9a58`. Opened by the agent pin upgrade of 2026-12-03, which kept Grok on the 1.x `cli/stable` channel (1.0.100) by the user's decision. First analysed 2026-12-03 against `main` at `e6888b770`.

### Tasks

1. **Decide whether and when to move Grok to the 2.0 "unified" line.** Status: done (2026-12-06): stay on 1.x; the evaluation is recorded below and in [Grok Build 2.0 (unified)](../../development/upgrade-agents.md#grok-build-20-unified).

### 1. Decide whether and when to move Grok to the 2.0 "unified" line

**Problem.** xAI has published Grok Build 2.0 ("unified"), but Orkestrator pins the 1.x `stable` channel. Staying on 1.x is safe today; it stops being safe once 1.x is no longer maintained, and 2.0 may already carry ACP behaviour (standard sub-agent, plan and compaction updates, steer) that the ACP bridge now understands but Grok 1.0.100 never sends.

**Context.** The Grok pin lives in `packages/toolchain/src/manifest.ts` (`PINNED_TOOLCHAIN_VERSIONS.grok`), its artifacts are fetched from `storage.googleapis.com/grok-build-public-artifacts/cli/grok-<version>-<target>`, and the channel pointer read on 2026-12-03 was `cli/stable` = `1.0.100`. The bridge launches `grok --always-approve agent stdio` and speaks ACP (`bridges/acp-bridge/`). The Grok runbook is "Grok (ACP)" in [upgrade-agents.md](../../development/upgrade-agents.md#grok-acp). The ACP bridge gates every stable ACP update on what the agent actually sends or advertises, so a 2.0 binary that sends them would light them up without code changes.

**Investigation.** Done on 2026-12-06 on mini (macOS arm64). The 2.0.13 binary was downloaded into a temporary directory, checked against its published `.sha256`, and run only with a throwaway `HOME` and `GROK_HOME`, an emptied environment (no API key) and no sign-in. It was deleted afterwards with that home. The real `~/.grok` was never read or written. Each question, with its answer, source and date:

- **Where 2.0 is published.** It is a separate feed in the same bucket, not a channel of the 1.x pointer. Sources: `https://x.ai/cli/unified/install.sh`, read 2026-12-06, and the bucket itself, read the same day. The stable feed is `cli/unified/latest` (2.0.13 on 2026-12-06, last modified 2026-12-05 01:48 UTC). The alpha feed is `cli/unified-alpha/latest` (2.0.15, last modified 2026-12-06 17:22 UTC). Both are served from `https://x.ai/cli/<feed>` with `storage.googleapis.com/grok-build-public-artifacts/cli/<feed>` as the fallback. Artifacts are `agent-host-<version>-<platform>` with `.sha256` and optional `.zst`/`.gz` copies, for `macos-aarch64`, `macos-x86_64`, `linux-aarch64` and `linux-x86_64`. The 2.0.13 raw binary is 311 MB on macOS arm64 (1.0.104: 192 MB). Users switch with `grok update --channel unified` and return with `grok update --legacy-stable`; `grok --version` starting `2.` means the new CLI (docs.grok.com/build/whats-new, read 2026-12-06; `docs.x.ai/build/*` now redirects to `docs.grok.com/build/*`).
- **Release history.** From the bucket's `Last-Modified` headers on the `linux-x86_64` `.sha256` objects (read 2026-12-06): 2.0.0 reached `unified-alpha` on 2026-11-19. 2.0.1 reached `unified` on 2026-11-20. Later `unified` releases were 2.0.5 (2026-11-30), 2.0.6 (2026-12-01), 2.0.7 (2026-12-02), 2.0.9 (2026-12-03) and 2.0.13 (2026-12-05). The x.ai changelog pages (`x.ai/build/changelog`, `x.ai/changelog/build`) refused automated fetches (HTTP 403), so the release notes themselves were not read.
- **Is 1.x still maintained.** Yes, as of 2026-12-06. `cli/stable` moved from 1.0.100 to 1.0.104 at 2026-12-05 01:44 UTC, three minutes before `cli/unified` moved to 2.0.13. 2.0.13 reports itself as `grok 2.0.13 (c886b8920efa, public 1.0.104) [unified]`, so the two lines are released together. No official page read on 2026-12-06 announces an end of life for 1.x. The ACP registry listing (`zed.dev/acp/agent/grok-build`) still installs `@xai-official/grok@1.0.100`.
- **ACP over `agent stdio`.** Still served. `grok agent stdio` is the documented ACP entry point (docs.grok.com/build/cli/headless-scripting and the bundled guide's `15-agent-mode.md`, read 2026-12-06). Probed signed out on 2026-12-06, every argv vector the bridge uses stays up, as at 1.x: `--always-approve agent stdio`, `--disable-web-search agent --no-leader stdio`, and `--always-approve agent --model … --reasoning-effort high stdio`. `--reasoning-effort` is still the flag name, with `--effort` as an alias, and a bogus flag still exits 2. `initialize` answers `protocolVersion: 1`, `loadSession: true`, `promptCapabilities` `image` and `embeddedContext` (no `audio`), `http` and `sse` MCP, and `sessionCapabilities` `list`, `resume` and `close`. It advertises no `fork` and no `systemPrompt`. `authMethods[0].id` is still `grok.com`, now named "Cursor" ("Sign in with Cursor"). `_meta.availableCommands` has five entries (1.x had seven), with `compact` still first. `session/new` ends in `Authentication required` (`no auth method id provided`). Unlike 1.x, no `_x.ai/session/setup` notifications arrive before that refusal.
- **What `agent stdio` now runs.** A new engine. Its debug log shows `agent stdio` running Grok's "hosted route" on the embedded agent-host: Cursor's agent harness. At first start the binary unpacks a 349 MB Node runtime (`host-dist`, `cursor-worker`, `node`, `deno`) into `$GROK_HOME/runtime/`. It logs that it sends Grok metrics, log lines and events "to the Cursor backend", held until a login exists. The binary names `api2.cursor.sh` and other `cursor.com` hosts, none of which are in Grok's required network domains. It logged "stdio auto-update skipped: not the managed install" for a binary outside `$GROK_HOME/bin`.
- **Stable ACP updates.** None. Offering `plan`, `subagents`, `session.compaction` and `elicitation` at `initialize` leaves the answer byte-identical to offering none. Neither the 2.0.13 binary's strings nor its agent-host bundle name `subagent_update`, `session_message_chunk`, `plan_removed`, `compaction_update` or `compaction_summary_chunk`. The `plan_update` and `session_message` hits in the bundle are Cursor-internal names (a protobuf field and a wake-notification kind), not ACP updates. The bundled guide lists the updates it streams as `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update` and the older `plan`. The binary still names `session_info_update`, `usage_update`, `available_commands_update`, `current_mode_update` and `config_option_update`. Grok's own extensions are still named in the binary: `x.ai/session/fork`, `x.ai/rewind/points`, `x.ai/interject`, `x.ai/mcp/elicit`, `x.ai/mcp/server_status`, `x.ai/session_notification`, `x.ai/sessions/changed`, `x.ai/closeOutcome`, `x.ai/task_backgrounded`/`task_completed` and `x.ai/compact_conversation`. `x.ai/mcp/servers_updated` was not found as a separate string; Rust packs adjacent literals, so its absence is weak evidence. 2.0 therefore brings none of the stable surface this to-do hoped for.
- **Session storage.** Two stores. Source: the user guide 2.0.13 unpacks into `$GROK_HOME/docs/user-guide`, read 2026-12-06. Chapter `17-sessions.md` keeps the 1.x layout: `~/.grok/sessions/<encoded-cwd>/<session-id>/` with `summary.json`, `updates.jsonl` (authoritative, drives `/resume` and restore), `chat_history.jsonl`, `plan.json`, `rewind_points.jsonl`, `signals.json`, `compaction_checkpoints/` and a new `subagents/`; `grok sessions search` adds a SQLite FTS5 index. Chapter `18-sandbox.md` adds the second store: "when the daemon backend runs the session" it keeps "the sockets, log and session store" under `~/.grok/daemon/run/<profile>` (strict and custom profiles; the other built-in profiles share one). On the daemon route, `--resume` also finds "a session an earlier Grok or the Cursor CLI saved there". `GROK_STORAGE_MODE` and the `features.writeback` pin are still documented. Which store an `agent stdio` session writes, and whether `session/load` of a 1.x session works, need a signed-in run: signed out, `session/new` refuses before anything is written.

**Decisions.**

- **Whether to move Grok to 2.0 now.**
  - **Stay on the 1.x `cli/stable` channel; reconsider when 1.x stops shipping or 2.0 sends a stable update the bridge wants (recommended).**
    - Pros: 1.x is released in lockstep with 2.0 (1.0.104 and 2.0.13 on 2026-12-05), so nothing forces a move. It keeps the engine every Grok check in the runbook was qualified on. 2.0 brings none of the stable ACP updates the move was meant to light up.
    - Cons: 2.0-only features (agent messaging, JavaScript workflows, third-party models) stay out of reach. A forced move later would need the qualification work below at short notice.
  - **Move to 2.0.13 now.**
    - Pros: ahead of any 1.x retirement; the signed-out ACP contract matches.
    - Cons: a different engine (Cursor's agent-host) behind the same argv, never run signed in here. New outbound hosts that restricted containers refuse. A second session store that the container state layout does not preserve. A 60% larger binary plus a 349 MB unpacked runtime per home. No ACP gain.
- **How to evaluate 2.0.**
  - **Unsigned probe first, then a signed-in qualification run (recommended).**
    - Pros: the unsigned probe (artifact location, `--help`, `strings` for ACP methods and stable updates, session storage layout for the re-trace) costs nothing and settles whether 2.0 still fits the ACP bridge; the signed-in run then only checks behaviour.
    - Cons: two passes; the signed-in half needs the user to sign in, so it becomes a manual-test checklist item.
  - **Bump straight to 2.0 in a pipeline.**
    - Pros: one change.
    - Cons: the user decided on 2026-12-03 to stay on 1.x until 2.0 is evaluated; an unknown launch contract could break every Grok session.

## Current state

The unsigned probe is done (2026-12-06) and recommends staying on 1.x. The signed-in half is not due, because no move is planned. What a move from 1.x would need is in [Grok Build 2.0 (unified)](../../development/upgrade-agents.md#grok-build-20-unified), which every Grok bump now re-checks.

## Constraints and rationale

- Grok stays on the 1.x `stable` channel until this evaluation recommends a move (user decision, 2026-12-03). On 2026-12-06 it recommends staying.
- Follow the shared binary procedure and the Grok steps in the upgrade runbook for any bump, including the four-target artifact records and the preserved-state re-trace.
- No paid provider calls in automated checks.

## Assumptions and decisions

### No signed-in run was arranged (task 1)

The recommended evaluation has a signed-in second pass. It was not added to the manual-test checklist, because it only matters for a move and no move is due. The runbook section lists it as the first prerequisite of a move.

### Probe environment (task 1)

The probe passed only `PATH`, a temporary `HOME`, `GROK_HOME`, the `XDG_*` directories, `TERM` and the bridge's own `GROK_*` policy variables. An `XAI_API_KEY` in the worker's environment therefore could not reach the binary, and no model call could be made. `--no-auto-update` was passed on every run but one, which checked the bridge's argv exactly.

## Related

- [Upgrading agent SDKs and binaries](../../development/upgrade-agents.md#grok-acp)
- [0007 provider SDK adoption backlog](0007-provider-sdk-adoption-backlog.md)
