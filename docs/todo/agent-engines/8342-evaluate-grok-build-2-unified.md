# Evaluate Grok Build 2.0 "unified"

## Task analysis

Analysed 2026-12-03 against `main` at `e6888b770`. Opened by the agent pin upgrade of 2026-12-03, which kept Grok on the 1.x `cli/stable` channel (1.0.100) by the user's decision.

### Tasks

1. **Decide whether and when to move Grok to the 2.0 "unified" line.** Status: open.

### 1. Decide whether and when to move Grok to the 2.0 "unified" line

**Problem.** xAI has published Grok Build 2.0 ("unified"), but Orkestrator pins the 1.x `stable` channel. Staying on 1.x is safe today; it stops being safe once 1.x is no longer maintained, and 2.0 may already carry ACP behaviour (standard sub-agent, plan and compaction updates, steer) that the ACP bridge now understands but Grok 1.0.100 never sends.

**Context.** The Grok pin lives in `packages/toolchain/src/manifest.ts` (`PINNED_TOOLCHAIN_VERSIONS.grok`), its artifacts are fetched from `storage.googleapis.com/grok-build-public-artifacts/cli/grok-<version>-<target>`, and the channel pointer read on 2026-12-03 was `cli/stable` = `1.0.100`. The bridge launches `grok --always-approve agent stdio` and speaks ACP (`bridges/acp-bridge/`). The Grok runbook is "Grok (ACP)" in [upgrade-agents.md](../../development/upgrade-agents.md#grok-acp). The ACP bridge gates every stable ACP update on what the agent actually sends or advertises, so a 2.0 binary that sends them would light them up without code changes.

**Investigation.** Not started. On 2026-12-03 none of the channel names `beta`, `preview`, `unified` or `next` resolved under `cli/`, so the 2.0 artifact location, its channel name and whether it still serves `agent stdio` over ACP are unknown.

**Decisions.**

- **How to evaluate 2.0.**
  - **Unsigned probe first, then a signed-in qualification run (recommended).**
    - Pros: the unsigned probe (artifact location, `--help`, `strings` for ACP methods and stable updates, session storage layout for the re-trace) costs nothing and settles whether 2.0 still fits the ACP bridge; the signed-in run then only checks behaviour.
    - Cons: two passes; the signed-in half needs the user to sign in, so it becomes a manual-test checklist item.
  - **Bump straight to 2.0 in a pipeline.**
    - Pros: one change.
    - Cons: the user decided on 2026-12-03 to stay on 1.x until 2.0 is evaluated; an unknown launch contract could break every Grok session.

## Constraints and rationale

- Grok stays on the 1.x `stable` channel until this evaluation recommends a move (user decision, 2026-12-03).
- Follow the shared binary procedure and the Grok steps in the upgrade runbook for any bump, including the four-target artifact records and the preserved-state re-trace.
- No paid provider calls in automated checks.

## Related

- [Upgrading agent SDKs and binaries](../../development/upgrade-agents.md#grok-acp)
- [0007 provider SDK adoption backlog](0007-provider-sdk-adoption-backlog.md)
