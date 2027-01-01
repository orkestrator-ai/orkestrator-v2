# Browser specs stop at the Docker permission dialog on a host without Docker access

## Task analysis

Analysed 2026-12-29 against `main` at `c18ccd245`. Found by the Test step of ork-1203, which changes no renderer, sidebar or design code.

### Tasks

1. **Let the local browser specs continue without Docker**. Status: open.

### 1. Let the local browser specs continue without Docker

**Problem.** When the user running the tests may not use the Docker socket, the app opens its modal "Docker permission required" dialog. It hides the sidebar from role queries, so a spec that does not dismiss it fails at its first step and tests nothing. `mise run test:agent:browser:isolated` and `mise run test:agent:design:isolated` cannot pass on such a host, whatever the change under test does.

**Context.** Seen on Linux host B (x64, 16 cores) on 2026-12-29 at `967eb9622`. `docker info` reported permission denied. All 7 design cases failed, and so did every failed browser case except the capped file tree one ([flake 2930](../../tests/flaky-tests/previews-annotations-and-gateway/2930-capped-file-tree-exceeds-test-budget.md)). Each failed case's page snapshot shows the dialog. Each one waits about 30 s first; the browser suite's gateway part reached its time limit at case 51 of 60, so its last cases did not run.

**Investigation.** `continueWithoutDocker` (`e2e/agent-testing/sidebar-project.ts`) already dismisses the dialog for `cli-ui`, `graph-designer-editing`, `graph-designer-mock` and `graph-run-view`, and `browser-gateway.spec.ts` has its own handler. These specs have neither: `agent-accounts`, `container-rebuild-cycle`, `design-canvas`, `external-folder-drop`, `file-save-conflicts`, `graph-designer`, `lazy-startup-dialogs`, `native-draft-attachments`, `pull-request-pane`, `terminal-input-resume` and `web-annotations-gateway`. `mise run test:agent:docker:isolated` needs the daemon to build its image, so it cannot run there at all and is not part of this task.

**Since then (2026-12-30).** #3066 took the second option below: the shared fixture `e2e/agent-testing/browser-test.ts` dismisses the dialog on every page (`docker-startup-dialog.ts`), and all 11 specs named above import their `test` from it. What is left is the run under Needs verification. ork-1229 did not do it: its build ran on Linux host A (x64, 16 cores), where Docker works, so the dialog never opens there.

**Decisions.**

- **Where should the dialog be dismissed?**
  - **Call the shared `continueWithoutDocker` in each spec whose cases use only local worktrees (recommended).**
    - Pros: follows the four specs that already do it; a container spec still fails when Docker is missing.
    - Cons: a new spec can forget it.
  - **Dismiss it in the shared browser login or fixture.**
    - Pros: one place, and new specs are covered.
    - Cons: a spec that needs Docker would get past the dialog and fail later with a less clear message.
  - **Give the test user Docker access on every host.**
    - Pros: no test change, and the Docker suite could run too.
    - Cons: grants root-level access to the host, which is the user's decision.

`container-rebuild-cycle` has container cases too, so only its local case ("Global settings opens the Docker tab and reviewed cleanup") may continue without Docker, and only if that case does not need the daemon.

## Needs verification

- On a host where `docker info` is refused, run `mise run test:agent:design:isolated` and `mise run test:agent:browser:isolated`. No failed case's page snapshot should show the dialog. Then this to-do can close. For a first look, name a few of the specs above, for example `mise run test:agent:browser:isolated file-save-conflicts.spec.ts pull-request-pane.spec.ts`.

## Related

- [Real-stack agent testing](../../development/agent-testing.md)
- [Flake 1315](../../tests/flaky-tests/web-ui/1315-graph-mock-browser-startup-closed.md) and [flake 3610](../../tests/flaky-tests/web-ui/3610-graph-run-view-blank-page-after-reload.md), which record the same dialog in specs fixed since
