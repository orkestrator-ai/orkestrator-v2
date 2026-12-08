# Antigravity: thinking levels for every model, not only the selected one

## Task analysis

Analysed 2026-12-08 against `main` at `c9a58b95e`. From the additional
improvements of the
[2026-12-07 Antigravity review](../../reports/2026-12-07-antigravity-review.md#additional-improvements)
(Orkestrator at `1ab38cc`).

### Tasks

1. **Probe each Antigravity model's thinking levels lazily in a disposable catalogue session**, so the picker shows the right levels before a model is chosen. Status: open (depends on 8320 task 2).

### 1. Probe each Antigravity model's thinking levels lazily in a disposable catalogue session

**Problem.** The composer shows thinking levels only for the model a session
currently has selected. Every other Antigravity model in the picker shows no
levels until it is picked, and a level picked first can be refused after the
switch.

**Context.** agy reports the thinking level as a `thought_level` session
config option, and its values belong to the selected model only.
`composerFromConfigOptions` in `bridges/acp-bridge/src/session-config.ts`
therefore gives `reasoning` only to the selected model when the provider is
`antigravity` (`ownsReasoning`), and the config patch path refuses a
thinking level the current `thought_level` option does not list ("The
selected thinking level is unavailable for this Antigravity model.").
The review proposes probing each model's levels lazily in a disposable
catalogue session: open a session, switch its model, read `thought_level`,
close it, and cache the answer per model in the catalogue the picker reads.

**Investigation.** Not started. Whether levels differ per model, what
switching a model in a throwaway session costs (it runs no model turn, but
it does start a session worker under `--process-per-session`), and whether
agy keeps the level across a model switch are all unrecorded: they need the
signed-in `configOptions` and thinking IDs that 8320 task 2 records. Build
against a fake agent that varies `thought_level` per model, then confirm on
the recorded shapes.

**Decisions.**

- **When to probe.**
  - **Lazily, the first time the picker needs a model's levels, one disposable session per catalogue refresh, cached until the catalogue changes (recommended).**
    - Pros: no cost for models nobody opens; one throwaway session, not one per model per tab.
    - Cons: the first open of an unprobed model shows levels after a short wait.
  - **Eagerly for every model at catalogue refresh.**
    - Pros: the picker is complete at once.
    - Cons: a model switch per model on every refresh, most never used.
  - **Never probe; keep levels for the selected model only (today).**
    - Pros: nothing to build.
    - Cons: the gap stays.
- **Where the probe runs.**
  - **In the catalogue path the cold model-catalogue probe already uses (`host-model-catalog/refresh.ts`), never in a user's tab session (recommended).**
    - Pros: a user's session never has its model switched under it.
    - Cons: needs a bridge with a valid sign-in, as the catalogue already does.
  - **In the user's own session.**
    - Pros: no extra session.
    - Cons: changes the model of a live conversation to read a list.

## Constraints and rationale

- A probe session is closed, never deleted, and never runs a model turn.
- A level the probe did not see for a model is never offered for it.

## Related

- [8320](8320-antigravity-live-qualification.md) task 2, which records the
  signed-in model and thinking shapes this task waits on
- [0004](0004-composer-model-parameters.md), composer model parameters across
  providers
- [2026-12-07 Antigravity review](../../reports/2026-12-07-antigravity-review.md)
