---
id: 2006
title: "Other action feedback: create environment, settings, pull requests, files"
phase: 2
plan: "FB-6, FB-10a, FB-10b, FB-10c, FB-10e, FB-10g"
status: not-started
depends_on: [2005]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-07
---

# 2006 · Other action feedback: create environment, settings, pull requests, files

- **Report:** [FB. Feedback on user actions](../../docs/reports/2026-12-07-ui-responsiveness.md#fb-feedback-on-user-actions)
- **Depends on:** [2005](2005-lighter-lists-and-polls.md) (shared files)
- **Blocks:** nothing
- **Parallel with:** 2001, 2002, 2004, 2007
- **Size:** M (FB-6 is the largest; the rest are small)
- **Area:** `apps/web/src/components/environments`, `components/settings`, `stores/pullRequestsStore.ts`, `hooks/useFilesPanel.ts`, `components/layout/useActionBarController.ts`. Read [`docs/architecture/settings-search.md`](../../docs/architecture/settings-search.md) before editing settings fields.

## Goal

The remaining actions that wait for the backend before showing anything
respond at once: creating an environment, flipping a settings switch, toggling
a pull-request label, reverting a file, opening a review dialog.

## Findings covered

All six were traced by one reader and not opened a second time.

| ID | What | Where | Evidence | Payoff |
| --- | --- | --- | --- | --- |
| FB-6 | The create-environment dialog stays open with a stage label through `createEnvironment`, then `updateEnvironmentAgentSettings`, plus a GitHub credential check for containers. The sidebar row is added only on the response. The backend's create command already accepts `agentSettings` and `pendingAgentLaunch`. | `apps/web/src/components/environments/CreateEnvironmentFlowDialog.tsx:354-398`, `:440`, `:482-490`; `apps/web/src/hooks/useEnvironments.ts:1068`; `components/environments/CreateEnvironmentDialog.tsx:1917-1921`; `apps/backend/src/core/commands/registry-environments.ts:328-333`, `:452-454` | traced | Medium |
| FB-10a | Global settings controls flip at once, but their effect on the app waits for a 400 ms debounce plus the save. The self-improvement switch waits for a patch and then a refresh. | `apps/web/src/components/settings/GlobalSettings.tsx:84`, `:1020`, `:1470`; `components/settings/SelfImprovementSettings.tsx:184-185`; `components/settings/SoundsSettings.tsx:60-90` | traced | Low–Medium |
| FB-10b | Pull-request label and reviewer toggles wait on GitHub with the menu disabled. | `apps/web/src/stores/pullRequestsStore.ts:616-638` | traced | Low–Medium |
| FB-10c | Reverting or deleting a file waits for the mutation and a full refresh. | `apps/web/src/hooks/useFilesPanel.ts:811-856` | traced | Low–Medium |
| FB-10e | The review and pull-request dialogs await an uncached repository configuration read before they open. | `apps/web/src/components/layout/useActionBarController.ts:828-830` | traced | Low–Medium |
| FB-10g | Saving environment settings always writes the allowed domains, even for a rename. | `apps/web/src/components/environments/EnvironmentSettingsDialog.tsx:814-818` | traced | Low |

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes. These findings were not re-checked for the report, so drop any that does not hold, with a dated reason.
- [ ] **FB-6, one call.** Establish which of the second call's fields the create command cannot take (the report could not confirm attachments and the interaction mode). Pass `agentSettings` and `pendingAgentLaunch` on create where it can, and keep the second call only for what remains.
- [ ] **FB-6, placeholder.** On submit, close the dialog and add a "Creating…" row to the sidebar under a temporary id. Replace it with the backend's record. On failure remove it and reopen the dialog with its draft and the error.
- [ ] **FB-6, credential check.** Run the container GitHub credential check without holding the dialog open; surface a failure on the new environment's row.
- [ ] **FB-10a.** Apply switches and selects without the debounce, as `SoundsSettings.tsx` does; keep the debounce for text inputs. Make the self-improvement switch flip at once and roll back on failure.
- [ ] **FB-10b.** Toggle labels and reviewers optimistically with rollback, as resolve-thread and file-viewed already are in the same store (`pullRequestsStore.ts:552-614`).
- [ ] **FB-10c.** Remove the reverted or deleted row at once and refresh behind it; restore it on failure.
- [ ] **FB-10e.** Open the dialog at once with its frame and fill in the repository configuration when it arrives; disable only the controls that depend on it.
- [ ] **FB-10g.** Write only the fields that changed.

## Tests

- [ ] Submitting the create dialog closes it and renders a "Creating…" row before `createEnvironment` resolves.
- [ ] A failed create removes the row and reopens the dialog with the same draft and the error shown.
- [ ] The temporary id is never sent to the backend and is never selectable as an environment.
- [ ] A settings switch takes effect without waiting 400 ms; a text input is still debounced.
- [ ] A label toggle renders before GitHub answers and rolls back on failure.
- [ ] A reverted file's row is gone before the mutation resolves and returns if it fails.
- [ ] The review dialog renders before `getRepositoryConfig` resolves.
- [ ] A rename issues no allowed-domains write.

## Invariants to keep

- The backend owns the environment record. The placeholder row is a view of a pending request; background work never depends on it, and it is replaced or removed when the request settles.
- The create draft is deleted only on success, as today.
- A failed GitHub credential check is still reported; moving it off the dialog must not hide it.
- Saving allowed domains still applies them to a running container when they did change (`AGENTS.md`, "Network Isolation").
- Reverting a file stays a confirmed, backend-performed action; only the row's disappearance moves earlier.
- Visual change: before and after images of an environment create (success and failure) and a settings switch.

## Decisions

1. **FB-6, when the dialog closes.**
   - On submit, with a placeholder row and reopen on failure (recommended): the user is back in the workspace at once, and nothing typed is lost.
   - On the create response, after folding the second call in: one round trip, no placeholder. Con: the dialog is still held for the slowest part.
   - As today.
2. **FB-6, where a failure appears.**
   - Reopen the dialog with the draft (recommended): the user can fix and resubmit.
   - A toast and a failed row: less disruptive. Con: the draft is a click further away.

## Done when

- [ ] Each of the six actions shows its result before the backend answers, with images for the environment create and one settings switch.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser`. On a
`dev:test` profile with `--fixture`: create a local environment, force a
create failure, reload during a create. Add `mise run test:agent:docker` only
if the container create path changes beyond the credential check's timing.
Review preparation runs `mise run test`.

## Needs live evidence or user approval

- FB-10b against a real pull request uses the user's GitHub account. The item
  proves the optimistic path with the store's tests and a faked GitHub answer.

## Notes

None yet.
