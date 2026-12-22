---
id: 3008
title: "Tool lists: rarely used groups behind find, describe and run"
phase: 3
plan: "M-2 (provider half)"
status: blocked
depends_on: [1007]
blocked_by: "2026-12-12: per-platform request evidence for Codex, OpenCode, Cursor and Grok (the loopback fakes record tool names or counts, not request bodies), and a find/describe/run surface on the agent tools: the existing trio serves only the operator Control MCP over public actions. See Notes."
owner: ""
branch: "network-bytes-model-1f03d6954ea0-r1"
pr: ""
updated: 2026-12-12
---

# 3008 · Tool lists: rarely used groups behind find, describe and run

- **Report:** [M. Bytes added to model requests](../../docs/reports/2026-12-11-network-bytes-review.md#m-bytes-added-to-model-requests) (M-2 (provider half))
- **Depends on:** [1007](1007-lean-tool-schemas.md)
- **Batch:** model requests, with [2030](2030-artifact-guidance-in-one-place.md), [2031](2031-shared-sub-schemas-published-once.md), [2032](2032-goal-carrier-sends-changes.md), [3007](3007-coordinator-rules-sent-once.md), [3009](3009-cursor-instructions-once-per-agent.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `apps/backend/src/core/agent-tools.ts`, `apps/backend/src/core/control-mcp/gateway.ts`, each bridge's MCP client. Read first: [control-mcp.md](../../docs/architecture/control-mcp.md), [agent-engines.md](../../docs/architecture/agent-engines.md), [platform-inconsistencies.md](../../docs/architecture/platform-inconsistencies.md).

## Goal

A provider that loads every tool schema on every request receives the common tools, and reaches the rest through three small ones.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| M-2 | Claude defers the Orkestrator tools and fetches schemas on demand. Whether Codex, OpenCode, Cursor, Pi or Grok defer anything was not verified; where they do not, the whole list goes out on every request. | `apps/backend/src/core/control-mcp/gateway.ts`; `apps/backend/src/core/control-mcp/coordinator-schema-size.test.ts` | Worker list 48,093 B, pipeline tab 58,700 B, coordinator 131,898 B (measured). Rarely used groups: credentials 5,227 B, annotations 3,824 B, schedules 3,794 B | reported; the coordinator size is checked against the test pin |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Establish for each platform, from its documentation or a recorded request against a loopback fake model, whether tool schemas are sent on every request. This is the unverified point the ticket rests on.
- [ ] For platforms that send everything, publish the rarely used groups through the existing find, describe and run tools.
- [ ] Leave platforms that defer on their own as they are.
- [ ] Pin the published size per platform in a test.

## Tests

- [ ] A grouped tool is found, described and run through the gateway tools with the same authorization as a direct call.
- [ ] A platform that defers natively still lists every tool.
- [ ] The per-platform size pin.

## Invariants to keep

- Authorization and capability policy apply to a tool run through the gateway exactly as to a direct call.
- A tool the scope may not call is not discoverable through find.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.

## Decisions

1. **Which groups move behind the gateway.**
   - **Credentials, annotations and schedules (recommended)**. Pros: about 12.8 KB a request, and each is used in few sessions. Cons: one extra call the first time one is needed.
   - Everything except mail and tickets. Pros: largest saving. Cons: more indirection for tools agents use often, which costs turns.

## Done when

- [ ] The per-platform table of what is sent on each request is in Notes, and the size pins show the saving where grouping applies.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Whether agents find grouped tools as reliably as listed ones needs paid model turns. Ask the user first.

## Notes

- **2026-12-12, blocked.** Only part of this ticket can be done on the evidence available, so nothing is built and only the drift box is ticked. Two things are missing, and neither is the user's to supply:
  1. **Which platforms send every schema.** The ticket's first step. Shown for two platforms of six (table below). Codex, OpenCode, Cursor and Grok need a recorded request against a loopback fake, and none of the fakes keeps request bodies today (`e2e/agent-testing/fake-anthropic-model.ts` keeps tool names; `mcp-fake-model.ts` logs names and counts under `MCPQ_FAKE_SHAPES=1`; the Cursor backend fake and the in-container fakes count requests). Extending one per platform to record the `tools` field (or Codex's `exec` description) is the next step, and is agent work with fake models.
  2. **The "existing find, describe and run tools".** They are the Control MCP gateway (`apps/backend/src/core/control-mcp/gateway.ts`, `find_actions`, `describe_action`, `run_action`, `run_status`). It is registered only for operator profiles (`control-mcp/tools.ts`, `registerGatewayTools(mcp, operator)`) and runs only `PUBLIC_ACTIONS`. Workers' credential, annotation and schedule tools are on the per-tab agent-tools MCP (`agent-tools.ts`), which has no such trio, and those tools are not public actions. Grouping them needs a new discovery trio on the agent tools, scoped per tab and per platform, with the authorization tests the ticket lists. That is a design change beyond "publish through the existing tools", so it waits on item 1 showing that a platform needs it.
- **2026-12-12, rework round 2: why there is no Pi-only build.** Review asked whether the recommended decision ("only for platforms shown to send every schema") allowed grouping on Pi alone now. It does not make the ticket completable, for two reasons that rest on the code, not on preference:
  1. The ticket's first Work item and its Done-when need the answer for every platform, and four are unshown. A Pi-only build would tick "publish the rarely used groups for platforms that send everything" while the set of such platforms is unknown. The board rule forbids ticking partial work, so the ticket would stay `blocked` either way.
  2. The Work item says to publish "through the existing find, describe and run tools". On the agent-tools MCP that Pi's bridge connects to (`apps/backend/src/core/agent-tools.ts`), no such tools exist. The trio lives in `control-mcp/gateway.ts`, is registered only on the operator Control MCP (`control-mcp/tools.ts`, `registerGatewayTools(mcp, operator)`), and `run_action` admits only `PUBLIC_ACTIONS` names, which do not include the credential, annotation or schedule tools. A Pi-only build would first have to design a new discovery surface on the agent tools: how `find` filters by the tab's scope so a tool the scope may not call stays undiscoverable, how `run` re-enters the same authorization as a direct call, and how an older bridge that lists every tool keeps working. That is the missing prerequisite this ticket's blocked reason names, and its Tests ("the same authorization as a direct call") presuppose it.
  The next step is agent work with fake models: record one request per platform against a loopback fake (item 1 above), then write the agent-tools discovery trio as its own ticket or as this ticket's first commit.
- **Drift.** `gateway.ts` is 320 lines and unchanged in role. `control-mcp/coordinator-schema-size.test.ts` still pins the coordinator list. Since [1007](1007-lean-tool-schemas.md), [2030](2030-artifact-guidance-in-one-place.md) and [2031](2031-shared-sub-schemas-published-once.md), the worker list (`agent-tools-schema-size.test.ts` fixture) is 41 tools and 34,781 B, against the report's 48,093 B. Measured today with the same fixture: credentials 4,202 B (7 tools: `request_credential`, `get_credential_request`, `list_credential_grants`, `run_with_credential`, `http_request_with_credential`, `get_credential_operation`, `cancel_credential_operation`), annotations 2,631 B (3 tools), schedules 3,111 B (`create_schedule`, `list_schedules`, `cancel_schedule`). Together 9,944 B, 29% of the list, against the report's 12,845 B.
- **What each platform sends, as far as shown** (from code and docs; nothing run live):

  | Platform | Every schema on every request? | Evidence |
  | --- | --- | --- |
  | Claude | No: defers MCP tools behind ToolSearch (`defer_loading`) | `packages/protocol/src/workflow-results.ts` (deferral and the always-load exception); `claude-mcp-always-load.live-probe.ts` reads `defer_loading` from a recorded request; coordinator transcripts show ToolSearch calls. Leave as is |
  | Pi | Yes | `bridges/pi-bridge/src/mcp.ts` registers each MCP tool as a Pi tool with its full `parameters`; Pi's chat-completions requests carry `tools` on every call, which the coordinator fakes read (`e2e/agent-testing/coordinator-routing-fake-model.ts`) |
  | Codex | Not shown for MCP schemas. The bridge forces `incremental_tools` (and its two route variants) off, and with it off each request declares the current turn's tools (`codex-config.ts`, checked by `live-network-lock.test.ts`). But in code mode the model's one tool is `exec`, with MCP tools reached from a cell, and `gpt-5.5` gets direct tools plus `tool_search`; whether MCP schemas are among the declared tools is unrecorded | `bridges/codex-bridge/src/codex-config.ts`; `e2e/agent-testing/container-fake-codex-review-api.ts`. `app-server/live-network-lock.test.ts` captures whole frames and is the nearest base for a recording |
  | OpenCode | Not shown. Configured MCP servers are reached through Code Mode (`execute`) | `docs/architecture/mcp-management.md` |
  | Cursor | Not shown. No fake for Cursor's model wire; the MCP qualification left it open | `docs/todo/mcp/0039-mcp-management.md` |
  | Grok | Not shown | — |

- **Paid check.** The ticket's paid check (do agents find grouped tools as reliably as listed ones) applies only once tools are grouped, and is tracked in the [manual-test checklist](../../docs/todo/manual-test/7568-manual-test-checklist.md) with grouping as a prerequisite.
- **Commit** on `network-bytes-model-1f03d6954ea0-r1`: the one whose subject names `network-bytes 3008` (Notes only; nothing built).
