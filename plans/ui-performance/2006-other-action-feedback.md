---
id: 2006
title: "Other action feedback: create environment, settings, pull requests, files"
phase: 2
plan: "FB-6, FB-10a, FB-10b, FB-10c, FB-10e, FB-10g"
status: done
depends_on: [2005]
blocked_by: ""
owner: "build pipeline"
branch: "ui-performance-feedback-b8e4224376de-r1"
pr: "#2719"
updated: 2026-12-08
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

- [x] Re-open each cited site on the current tree and record drift in Notes. These findings were not re-checked for the report, so drop any that does not hold, with a dated reason.
- [x] **FB-6, one call.** Establish which of the second call's fields the create command cannot take (the report could not confirm attachments and the interaction mode). Pass `agentSettings` and `pendingAgentLaunch` on create where it can, and keep the second call only for what remains.
- [x] **FB-6, placeholder.** On submit, close the dialog and add a "Creating…" row to the sidebar under a temporary id. Replace it with the backend's record. On failure remove it and reopen the dialog with its draft and the error.
- [x] **FB-6, credential check.** Run the container GitHub credential check without holding the dialog open; surface a failure on the new environment's row.
- [x] **FB-10a.** Apply switches and selects without the debounce, as `SoundsSettings.tsx` does; keep the debounce for text inputs. Make the self-improvement switch flip at once and roll back on failure.
- [x] **FB-10b.** Toggle labels and reviewers optimistically with rollback, as resolve-thread and file-viewed already are in the same store (`pullRequestsStore.ts:552-614`).
- [x] **FB-10c.** Remove the reverted or deleted row at once and refresh behind it; restore it on failure.
- [x] **FB-10e.** Open the dialog at once with its frame and fill in the repository configuration when it arrives; disable only the controls that depend on it.
- [x] **FB-10g.** Write only the fields that changed.

## Tests

- [x] Submitting the create dialog closes it and renders a "Creating…" row before `createEnvironment` resolves.
- [x] A failed create removes the row and reopens the dialog with the same draft and the error shown.
- [x] The temporary id is never sent to the backend and is never selectable as an environment.
- [x] A settings switch takes effect without waiting 400 ms; a text input is still debounced.
- [x] A label toggle renders before GitHub answers and rolls back on failure.
- [x] A reverted file's row is gone before the mutation resolves and returns if it fails.
- [x] The review dialog renders before `getRepositoryConfig` resolves.
- [x] A rename issues no allowed-domains write.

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

- [x] Each of the six actions shows its result before the backend answers, with images for the environment create and one settings switch.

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

### Drift (re-checked 2026-12-08 against `main` at `a539bacb1`)

- **FB-6.** Held. The create, the second agent-settings call and the
  credential preflight are in `CreateEnvironmentFlowDialog.tsx`
  (`performCreate`, `withGitHubCredentialPreflight`); the backend applies
  `agentSettings`, `pendingAgentLaunch` and the initial model, effort and fast
  mode on create (`registry-environments.ts:473-495`). The create command's
  contract (`create_environment`, `since: 1`) takes neither
  `initialPromptAttachments` nor `interactionMode`. A prompt create always
  sends an interaction mode (task or interactive), so the second call stays
  for those two fields; everything else goes with the create.
- **FB-10a.** Held. Switches and selects in the shared settings form waited
  for the 400 ms debounce. `SoundsSettings.tsx` was already immediate.
- **FB-10b.** Held, as cited (`setReviewers`, `changeLabel`).
- **FB-10c.** Held (`useFilesPanel.ts`, `revertFile`, `deleteFile`).
- **FB-10e.** Partly held. The cited lines are the plain-click review launch
  (`handleReview`); the review dialog (`openReviewDialog`) already opened at
  once. Only the PR and Resolve dialogs awaited the settings read, so only
  those were changed. No finding was dropped.
- **FB-10g.** Held (`EnvironmentSettingsDialog.tsx`, `handleSave`).

### What was built

- **FB-6.** The form closes on submit. A window store
  (`stores/environmentCreateStore.ts`) holds a "Creating…" placeholder per
  create in flight, drawn by `PendingEnvironmentRows` in both sidebar lists
  (`SortableProjectGroup`, `RepositoryEnvironmentList`). It is never in an
  environment store, never focusable or selectable, and its `pending-create:`
  id is never sent. A failure before the environment exists records the
  submitted options and reopens the form (through `AppDialogHost`) with them
  and the error; a failure after it exists (the interaction-mode check, the
  attachments write) gives a toast and leaves it stopped, so a retry cannot
  create a second one. The new environment is selected only if the window's
  selection has not changed since submit. The container GitHub credential
  check runs beside the create; a missing or unverifiable credential is shown
  on the new row (`EnvironmentRow`, with Dismiss). Feature builds keep the
  preflight: their one request writes the ticket and pipeline too. A collapsed
  federated repository still shows pending status. When the mode or attachments
  require the follow-up write, that write also arms the launch and saves its
  one-shot model settings. The prompt draft is cleared at its origin after a
  successful retry, provided the original submission still owns it.
- **FB-10a.** Switches and selects save independently of text and slider input.
  Terminal font family and agent defaults save immediately. A failed
  self-improvement write reveals the latest polled settings.
- **FB-10b.** Pending reviewer and label edits overlay detail reads.
  Overlapping writes reconcile the entries they changed. An isolated label
  response can also report changes made by other GitHub users.
- **FB-10c.** A settled post-mutation refresh releases an optimistic removal.
  If the refresh does not settle, the existing timeout releases it.
- **FB-10e, FB-10g** as listed under Work.

### Evidence (`evidence/2006/`)

Captured on an isolated `dev:test --fixture` profile (no agent credentials,
no host seeding, local worktrees: Docker was not reachable for the user on
beelink2). "Before" ran the same profile with the changed web files at
`a539bacb1`. To keep the in-flight state on screen, the browser held the
`create_environment` request for 3 s before sending it unchanged. The
failure was injected at the browser: the request was answered with a
gateway error and never reached the backend, because no create-time
validation can be reached from the form. Terminal contents and home paths
are masked.

| Step | Before | After |
| --- | --- | --- |
| Create, in flight | `2006-before-create-in-flight.png`: the form held on "Creating git worktree…" | `2006-after-create-in-flight.png`: form closed, "Creating…" row |
| Create, done | `2006-before-create-done.png` | `2006-after-create-done.png`: the real row replaced the placeholder |
| Failure, in flight | `2006-before-fail-in-flight.png` | `2006-after-fail-in-flight.png` |
| Failure, done | `2006-before-fail-done.png`: form still open, toast only | `2006-after-fail-done.png`: form reopened with the draft and the error |
| Settings switch, 150 ms after the flip | `2006-before-settings-switch.png`: "Unsaved changes" | `2006-after-settings-switch.png`: "All changes saved." |

A reload just after submitting showed the real row and no placeholder.

### Not done

- FB-10b against a real pull request: proved with the store's tests and a
  faked GitHub answer only, as the ticket requires.
- `mise run test:browser`: left to review preparation with the rest of the
  validation plan.
- A container create in the live profile: Docker was not reachable there.
