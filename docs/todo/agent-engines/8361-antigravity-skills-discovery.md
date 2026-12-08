# Antigravity: read-only skills discovery

## Task analysis

Analysed 2026-12-08 against `main` at `c9a58b95e`. From the additional
improvements of the
[2026-12-07 Antigravity review](../../reports/2026-12-07-antigravity-review.md#additional-improvements)
(Orkestrator at `1ab38cc`).

### Tasks

1. **List Antigravity's skills read-only**, from `.gemini/skills`, `.agents/skills` and `.agent/skills` plus agy's global configuration. Status: open.

### 1. List Antigravity's skills read-only

**Problem.** The skills page lists what each provider will load, but not for
Antigravity, so a user cannot see which skills agy has.

**Context.** `apps/backend/src/core/agent-skills.ts` discovers installed
skills read-only, per provider, from user-level roots only (the settings page
has no project context), and `readAgentSkillFile` refuses any path outside
the roots it enumerated. `AGENT_SKILL_PROVIDERS` lists Claude, Codex,
Cursor, Grok, OpenCode and Pi; Antigravity is absent.
[agent-engines.md](../../architecture/agent-engines.md#antigravity) records
that agy's skills, rules, plugins and own MCP file are neither discovered nor
edited. The review names the roots agy reads: `.gemini/skills`,
`.agents/skills` and `.agent/skills`, plus its global configuration.

**Investigation.** Not started. The roots come from the review, not from a
recorded agy run. Before adding them, check the pinned 1.5.23 binary's
documentation or help output for which are user-level (under `$HOME`) and
which are repository-level, and their precedence; only the user-level ones
belong on the settings page, as for every other provider. Discovery is
file-only and needs no sign-in, so fixture tests with temporary homes cover
it.

**Decisions.**

- **Scope of the list.**
  - **User-level roots only, read-only, the same as every other provider (recommended).**
    - Pros: no new trust surface; reuses `agent-skills.ts`'s root confinement and its tests.
    - Cons: project skills in a repository's `.agents/skills` stay unlisted, as they are for other providers.
  - **Also list repository roots.**
    - Pros: shows everything agy might load in a session.
    - Cons: the settings page has no project context, and it would differ from every other provider.
- **Editing.**
  - **No editing; discovery only (recommended).**
    - Pros: matches the review's "read-only"; agy owns its configuration.
    - Cons: users still edit files by hand.
  - **Add create and edit.**
    - Pros: parity with providers whose skills can be managed.
    - Cons: writes into another program's configuration without a qualified format.

## Constraints and rationale

- Nothing here writes; a path outside an enumerated root is refused.
- Shared roots (`~/.agents/skills`) are listed once per provider that reads
  them, as today.

## Related

- [Agent capabilities management](../../architecture/agent-capabilities-management.md)
- [2026-12-07 Antigravity review](../../reports/2026-12-07-antigravity-review.md)
- [8320](8320-antigravity-live-qualification.md), Antigravity live
  qualification
