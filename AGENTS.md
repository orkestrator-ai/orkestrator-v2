# Agent Instructions

This file provides specific guidance for AI agents working on this codebase.
The living documentation catalog is [`docs/README.md`](docs/README.md).

Orkestrator AI is an Electron desktop application for managing isolated Docker-based and local-worktree development environments for Claude Code, Codex, OpenCode, Cursor Agent, Grok Build, Pi, and Antigravity.

This file holds only the rules that apply everywhere, and it must stay under
32 KiB: Codex reads no more than that by default. Put a rule for one area in
that area's file or guide below and link it here. `mise run guards` fails when
an instruction file outgrows its limit
([linting.md](docs/development/linting.md#instruction-file-sizes)).

## Read before changing these areas

Area-specific rules live next to the code or in a guide, and each is as binding
as this file. Read the matching one before editing in that area; Claude Code
loads the `AGENTS.md` files automatically when it reads a file there, other
agents may not.

| Area | Read first |
| --- | --- |
| Any bridge, or backend code that calls bridge routes (`http-bridge/provider*`, `bridge-session-close.ts`, the activity sweep), tab close and conversation retention | [`bridges/AGENTS.md`](bridges/AGENTS.md) |
| `bridges/claude-bridge/`, the coordinator shell allowlist | [`bridges/claude-bridge/AGENTS.md`](bridges/claude-bridge/AGENTS.md) |
| Steering a running Claude turn (`claude-steer-*`, `steerClaudeSession`) | [claude-steering.md](docs/architecture/claude-steering.md) |
| `bridges/codex-bridge/` | [`bridges/codex-bridge/AGENTS.md`](bridges/codex-bridge/AGENTS.md) |
| `bridges/pi-bridge/` | [`bridges/pi-bridge/AGENTS.md`](bridges/pi-bridge/AGENTS.md) |
| `bridges/cursor-bridge/` | [`bridges/cursor-bridge/AGENTS.md`](bridges/cursor-bridge/AGENTS.md) |
| `bridges/acp-bridge/` | [`bridges/acp-bridge/AGENTS.md`](bridges/acp-bridge/AGENTS.md) |
| `docker/`, the base image, container storage and lifecycle, network isolation and the firewall, Playwright in containers | [`docker/AGENTS.md`](docker/AGENTS.md) |
| `apps/web/`: UI components, loading states, stores | [`apps/web/AGENTS.md`](apps/web/AGENTS.md) |
| OpenCode provider or its `opencode2` pin (`core/opencode2/`) | [agent-engines.md](docs/architecture/agent-engines.md#maintaining-the-opencode-integration) |
| Coordinator qualification (`coordinator/providers.ts`) | [coordinator.md](docs/architecture/coordinator.md#changing-qualification) |
| Agent Capabilities (`core/capabilities/`, `capability-resources*`, `settings/capabilities/`) | [agent-capabilities-management.md](docs/architecture/agent-capabilities-management.md) |
| Automations: scheduled jobs and events (`scheduled-jobs/`, `automation-events/`, `schedule.*` actions, schedule tools) | [scheduled-jobs.md](docs/architecture/scheduled-jobs.md), [automations.md](docs/architecture/automations.md) for events |
| The order of a build pipeline or Multi Review and its Test step, the test list and its checking (`build-pipeline/test-step*`, `review/test-step*`, `core/test-selection/`, `change-tests.ts`, `.orkestrator-change-tests.json`) | [test-step.md](docs/architecture/test-step.md) |
| Whether a pull request may merge automatically (`core/merge-decisions/`, `authorized-merge.ts`, `agents-md-merge.ts`, `pr-auto-merge.ts`, `autoMergeRequireChecks`) | [merge-decisions.md](docs/architecture/merge-decisions.md) |
| Pipeline long checks (`build-pipeline/long-check*`, `start_long_check`, `get_long_checks`) | [pipeline-long-checks.md](docs/architecture/pipeline-long-checks.md) |
| Agent credentials (`core/credentials/`, `credential_*` commands, the credential tools) | [agent-credentials.md](docs/architecture/agent-credentials.md) |
| Slash-command discovery or dispatch | [native-agent-commands.md](docs/architecture/native-agent-commands.md) and [`bridges/AGENTS.md`](bridges/AGENTS.md#native-slash-commands) |
| The public CLI and `public_action` (`core/public-api/`, `packages/protocol/src/public-api*.ts`, `packages/cli`) | [public-cli.md](docs/architecture/public-cli.md#rules-when-changing-it) |
| Stored state: any backend store, record shape or migration (`core/storage/`) | [storage.md](docs/architecture/storage.md#storage-rules) |
| Backend commands (`commands/registry*.ts`, `packages/protocol/src/contract/**`): adding, converting or changing a command or domain | [version-compatibility.md](docs/architecture/version-compatibility.md#domain-contracts) |
| How projects or environments are listed or displayed (`components/sidebar/`, `EnvironmentItem*`, `components/federation/`, `lib/federation/aggregate.ts`, `node-summaries.ts`) | [federation.md](docs/architecture/federation.md#one-presentation-for-both-paths) |
| File transfers (`core/file-transfers/`, `nodes/node-transfers.ts`) | [file-transfers.md](docs/architecture/file-transfers.md) |
| Another node's workspace in the window, node scopes, their tiers, budgets and snapshots (`lib/node-scope/`, `InTreeWorkspace`, `RemoteWorkspaceRegion`, `lib/federation/in-tree-scopes.ts`) | [federation.md](docs/architecture/federation.md#node-scopes-one-scope-per-node-in-the-windows-tree); store recipe in [node-scopes.md](docs/development/node-scopes.md) |
| Settings fields, sections or their search (`components/settings/`, `lib/settings-catalog/`) | [settings-search.md](docs/architecture/settings-search.md) |
| Rich interactions (`rich-interactions/`, `components/chat/interactions/`, `rich_interaction_*` commands, the interaction agent tools, frame `result-candidate`) | [rich-interactions.md](docs/architecture/rich-interactions.md) |
| The renderer's Content Security Policy, the preload sandbox, renderer permissions | [renderer-security.md](docs/architecture/renderer-security.md) |
| Logging, `createLogger`, log areas and events, the Electron relay, live logging settings | [logging.md](docs/architecture/logging.md) |
| Unread marks: what an environment's failure or finish mark holds, why it failed or was interrupted, and what clears it (`storage/unread-work.ts`, `completionOutcome`, `failure-reasons.ts`, `planned-stop.ts`) | [unread-attention.md](docs/architecture/unread-attention.md) |
| The `/goal` loop (`native-agent/goal*`, `report_goal`) | [goals.md](docs/architecture/goals.md) |
| The record a finished build or Multi Review leaves (`core/work-history/`, `storage/work-history.ts`, `list_recent_work`) | [work-history.md](docs/architecture/work-history.md) |
| Suborks (`native-agent/subork*`, `agent-tools-subork*`, `coordinator-suborks.ts`, `subork-actions.ts`, `ask_agents`) | [suborks.md](docs/architecture/suborks.md) |
| Rendered UI or browser-visible behavior: the required real-browser test cycle | [agent-testing.md](docs/development/agent-testing.md#frontend-change-checklist), with its [safety boundaries](docs/development/agent-testing.md#safety-boundaries) |
| Choosing, writing or debugging tests, `mock.module()`, flaky tests | [testing-guide.md](docs/development/testing-guide.md) |
| Driving a test profile with the `orkestrator` CLI | [cli-testing.md](docs/development/cli-testing.md) |
| Formatter, lint and typecheck findings, module boundaries, disable directives | [linting.md](docs/development/linting.md) |
| Agent SDK/CLI version bumps | [`docs/development/upgrade-agents.md`](docs/development/upgrade-agents.md) |
| Bun, dependencies, lockfiles, a workspace `package.json` | [upgrade-agents.md](docs/development/upgrade-agents.md#updating-bun-and-lockfiles) |
| Naming a machine, account or private address in any file, test or screenshot; the private list of names | [machine-names.md](docs/development/machine-names.md) |
| Version bumps; cutting, building or publishing a release (`release:*`, `publish:cli`, `scripts/release-*`) | [releasing.md](docs/development/releasing.md) |
| Merging `main`, merge drivers | [git-workflow.md](docs/development/git-workflow.md) |
| To-dos (`docs/todo/`): adding, sorting, classifying or acting on them, changing a file's status, rating or existence | [`docs/README.md`](docs/README.md#todo) and [Sorting to-dos](docs/README.md#sorting-to-dos) |

## Show every visual change as an image in the transcript

When the user asks for a change to anything they can see, show them a picture
of it in your reply. This covers UI components, CSS, layout, spacing, colours,
icons, themes, animations, empty and error states, rendered Markdown, diagrams,
charts and generated images. Do not describe a visual change in words alone or
leave the user to run the app to see it. This applies to every agent, workers
included, and to proposals: when you offer design options before building one,
render each option.

Save each image under a new name in `output/visual-previews/` in your worktree
and embed it in the reply text with Markdown image syntax and an absolute path.
Images must not show gateway tokens, credentials or other secrets. How to render
them, what to show and which paths work are in
[visual-previews.md](docs/development/visual-previews.md).

## Main Branch and Pull Request Policy

All changes to `main` must be integrated through a pull request. Agents must
**never commit or push directly to `main`**, and must not merge, squash, or rebase a
pull request into `main` themselves. Agents may prepare a feature branch, push
that branch explicitly, and open a pull request for review; the final merge into
`main` must be left to a human maintainer.

Before pushing, verify both the current branch and its configured upstream. If
either operation would update `main` directly, stop and correct the branch or
upstream configuration instead of pushing.

Compare and merge with `origin/main` after `git fetch origin`, never a local
`main`, and never open a pull request that conflicts with it. Read
[git-workflow.md](docs/development/git-workflow.md) before merging or rebasing:
it covers the merge drivers to register first.

## Background Work and Transport Invariants

Environments keep doing work while another environment is active in the UI. Do
not assume the active React tree is mounted, subscribed to events, or able to
receive every Electron IPC/SSE/tmux update. When changing background behavior
(agent sessions, tmux, terminals, local servers, Docker, file watchers, PR
monitoring, build pipelines) or gateway, bridge, terminal, streaming, replay,
compression, or synchronization code, preserve these invariants:

1. Long-running state lives in the backend, bridge, persistent store, or
   external process, not only in mounted React state. Foreground components
   rehydrate from an authoritative snapshot when they mount or become active.
2. A component unmount or inactive environment does not stop background work.
   Unmount means "not visible", not "cancel"; tie cleanup to an explicit stop.
3. Live events are incremental updates over authoritative snapshots, never the
   only source of truth.
4. Every missed event is detectable through a revision gap, generation change,
   expired cursor, or explicit reconciliation frame.
5. Terminal output may be dropped only under bounded backpressure, with an
   explicit desync signal and exact snapshot recovery.
6. Authoritative state events must not be silently dropped.
7. Replay subscribes before it calculates and flushes the replay range.
8. A connected SSE frame echoes the client's cursor; it must not jump the
   client to the latest server revision before replay completes.
9. Codex app-server's stdout loop never awaits rendering, SSE writes, browser
   work, or other consumers.
10. Approval timeout, disconnect, malformed answers, and generation death deny
    rather than approve.
11. Every queue, replay ring, decoded request, rewritten response, and
    compression buffer has explicit byte and count bounds.
12. Metrics and logs never contain prompts, terminal contents, file contents,
    credentials, tokens, or attachment data.
13. Closing a tab never deletes the conversation. Never call Claude's
    `DELETE /session/:id` or SDK `deleteSession`, Codex `thread/delete`, or
    OpenCode's session delete (`DELETE /api/session/:id`) from a close path.
14. A transcript row is one model response (one step of the agent loop),
    never a whole turn. A turn kept alive by background work runs for hours,
    and a multi-megabyte row fits no transcript window: readers get only a
    trimmed copy and lose its start once newer rows push it out of the live
    tail. Late updates find the row holding their call, a changed row outside
    the live tail still reaches readers (`revisedMessages`), and everything
    that leaves the live tail stays reachable through history paging. See
    `bridges/AGENTS.md` ("Transcript rows"); each bridge's `AGENTS.md` names
    its row boundary.
15. Anything that schedules its own work (a timer, a retry or probe loop, a
    watcher, a listener on a shared object) exposes a way to stop it that its
    owner calls, and tests call it in `afterEach`. Unmount is not cancel
    (invariant 2), so the stop is explicit: `disposeBrowserGatewayApi` is the
    model. Without one, a gateway's cookie-session retry, the App's Docker
    probe and a store's lock holder each outlived their test and were counted
    by whichever test ran next.
16. A process or component announces that it is ready only once it can handle
    everything that may follow the announcement. Install signal handlers and
    traps, register listeners and bind ports first, then print the ready line,
    resolve the ready promise or post `ready`. Announcing first let an early
    SIGTERM orphan a shell wrapper's command, kill a probe server with exit
    143, and let a replaced frame's late `ready` be accepted.

Test the inactive-environment path: start work, switch away, let it progress or
finish, return, and verify status, messages, pending prompts and controls.

## Unhandled Rejections Are Fatal

Under Bun an unhandled promise rejection terminates the process once the entry
module has finished evaluating. The backend and all five bridges install
`installFatalRejectionGuard` (`packages/protocol/src/fatal-rejections.ts`) at
startup; install it in any new long-lived entrypoint. It is inert under
`bun test` (`NODE_ENV=test`) so tests still fail on unhandled rejections.

The guard is a floor, not a licence: a backend exit takes Local offline for the
session. When aborting an `AbortController` whose signal is shared with
in-flight work, check that every consumer of that signal has a rejection
handler. A guard log line every turn is still a bug.

## Stack and Layout

React 19, TypeScript, Tailwind CSS v4, shadcn/ui and Zustand in `apps/web`;
Electron in `apps/desktop`; the standalone Bun backend in `apps/backend`
(`src/core/`); shared contracts in `packages/protocol`; the pinned agent toolchain
(manifest, installer) in `packages/toolchain`; the published
`orkestrator` CLI in `packages/cli`; native-mode bridge servers in `bridges/`;
the container image in `docker/`.

- Register backend commands in `apps/backend/src/core/commands/` through
  `createCommandRegistry()` (`registry.ts`), using the existing `CommandContext` and
  `StorageService` patterns rather than renderer-only state.
- Desktop windows and views with a preload run `sandbox: true`, so preloads are
  bundled as CommonJS and may require only `electron`; see
  [`docs/architecture/renderer-security.md`](docs/architecture/renderer-security.md).
- Electron's IPC handlers are in `apps/desktop/electron/ipc.ts` and the
  renderer-facing native API in `preload-api.ts`; Claude tmux mode is in
  `apps/backend/src/core/tmux/`.
- Application data lives in `~/Library/Application Support/orkestrator-v2/`
  (macOS) or `${XDG_CONFIG_HOME:-~/.config}/orkestrator-v2/` (Linux).

## Splitting large classes

Split a large class by responsibility into collaborators (modules or small
classes that take a shared context object), not into `extends` layers. A class
cut into `-base` / `-core` / `-extra` files chained by `extends` and held
together by `abstract` forward declarations is still one class, just harder to
read. `tests/unit/inheritance-chains.test.ts` fails on any new project-class
inheritance; a deliberate one-level subclass (an error refinement, a hook
override) goes in its `INTENTIONAL_SUBCLASSES` list with a reason.

## Task Runner - mise; Package Manager - Bun

Use mise for repository-level tasks and Bun for package management and focused
commands. Never use npm or yarn.

```bash
bun install              # NOT npm install
mise run <task>          # Repository-level task; NOT npm run
mise run test            # Default (deterministic) suite; NOT bare root-level `bun test`
bun test <explicit-path> # Focused Bun test-runner invocation only
bunx <package>           # NOT npx
bun <file>               # NOT node <file>
mise run dev             # Run the Electron application
mise run build           # Build for production
```

Bun automatically loads `.env` files. At the repository root, bare `bun test`
performs direct discovery and can collect Playwright/E2E specifications and
unrelated fixtures, so it is never a substitute for `mise run test`.

### Running tests

[`docs/development/testing-guide.md`](docs/development/testing-guide.md) is the
source of truth for testing. Before planning or running checks, and always when
preparing a review, read
[Choosing validation for a change](docs/development/testing-guide.md#choosing-validation-for-a-change):
it decides which suites a change needs, which of them a worker leaves to review
preparation, and which are never added by default.

Run every test, typecheck, build verification, or smoke suite through
`test:logged`, one command per suite so each exit status maps to one check. It
streams output to a private bounded file, preserves the exit status, deletes
passing output, and compresses failing evidence. Do not add a second `tee`.

```bash
mise run test:changed # Fast affected-only feedback; not final handoff proof.
mise run test:files -- <path>... # Named test files from their owning suites; fails when one runs no tests.
mise run test:logged -- --name root-tests -- bun test ./tests --parallel=4 --only-failures
mise run test:logged -- --name web-typecheck -- bun run --cwd apps/web typecheck
```

The exit status is authoritative; if a tool buffer maxes out, read the
compressed artifact the runner prints with bounded reads (`gzip -cd ... | tail`)
rather than inferring the result. Always pass `--parallel` to a direct suite.

A failure is a flake only if the owning file passes when rerun alone. Record it
in the same change in [`docs/tests/flaky-tests/`](docs/tests/flaky-tests/0000-index.md),
the only flake registry, and never hide one by skipping or loosening the test
([how](docs/development/testing-guide.md#diagnose-a-failure)).

For real-stack UI QA use isolated `dev:test` profiles with `--fixture`, never a
production instance or this checkout as the project. Never print, paste, or save
the gateway token — sign in with `mise run dev:login`. Never use broad cleanup
(`docker prune`, killing by name or port); stop and reset the profile with
`dev:stop`/`dev:reset` when done.

## Production Orkestrator shares this host

Orkestrator is built with Orkestrator, so assume the production app is running
on the same machine, and that your shell, tests, and fixtures are descendants
of its backend. Its backend, bridges, agent CLIs, and `opencode serve`
processes look like the ones tests start. Killing one ends every agent session
on the host, including yours. The production backend has been SIGKILLed during
agent-run `mise run test` suites.

- Signal only processes you spawned, through the handle or PID you recorded at
  spawn time. Signal a process group only if you created it detached.
- Never kill by name, pattern, or port (`pkill`, `killall`, `fuser -k`,
  `kill $(lsof ...)`), and never signal `process.ppid`, an ancestor, PID `0` or
  `-1`, or a group you did not create.
- Before signalling a PID read from a file, registry, or `ps` scan, confirm
  its identity (start time and exact command line), because PIDs are reused.
- Never point a test or fixture at `~/.config/orkestrator-v2`, its toolchains,
  or its fixed ports; use a temporary data directory or an isolated `dev:test`
  profile.
- Docker is shared the same way. Never run `docker system prune`,
  `docker volume prune` or any other `docker … prune`, and never remove a
  container, volume or network you did not create. Label throwaway ones with
  `--label orkestrator.agent-session=<id>` (generate one id per session with
  `openssl rand -hex 16` or equivalent) and remove exactly those before
  finishing. Every agent gets the same rule
  ([environment-isolation.md](docs/architecture/environment-isolation.md#docker-is-shared-by-every-session)).
- A fake child process in a test gets a pid above every platform's `pid_max`
  (`fakePid(n)` from `@orkestrator/protocol/testing/fake-pids`), never a
  plausible one: code under test may signal the fake's whole process group.
- Claude Code sessions in this repository run
  `scripts/agent-hooks/block-broad-kill.ts` before every shell command
  (`.claude/settings.json`), which refuses `pkill`, `killall`, `fuser -k`,
  `kill` with computed targets and `kill 0`/`-1`. Other agents get no such
  hook; the rule binds them all the same. Do not work around a refusal.

[`testing-guide.md`](docs/development/testing-guide.md#production-orkestrator-shares-this-host)
has the reasons and how to apply this in test code.

## Formatting, linting and typechecking

Run them from the repo root: `mise run format`, `mise run format:check`,
`mise run lint`, `mise run lint:fix`, `mise run guards` (the repository-wide
guards), `mise run typecheck`, or `mise run check` for all of them. Format only
with `bun fmt` (or `mise run format`), never `oxfmt` or Prettier. Lint warnings
do not fail the build, so read the output and add none. Fix a finding by
changing the code; a disable directive is only for a rule that is wrong about
that site. The rules and their reasons are in
[linting.md](docs/development/linting.md).

Never hand-edit a lockfile. After a dependency, Bun or workspace `package.json`
change, regenerate them as
[Updating Bun and lockfiles](docs/development/upgrade-agents.md#updating-bun-and-lockfiles)
describes.

## Code review

For shared workflows, apply the [backend ownership checklist](docs/architecture/backend-ownership.md#review-checklist) and inspect advisory findings with `mise run guards -- --only backend-ownership`.

- When asked to code review, do not make changes to files until the user has specifically asked you to address issues or coverage gaps. A request for review is a request to just identify issues. It should not involve changes until approved.

## General guidance

- Avoid files larger than 2000 lines of code. Where files get this big, split them into smaller files, groups around a logical boundary. Also split the tests so that they line up with the split on the file they are testing.
- Do not log secrets such as API keys, tokens, SSH keys, or credential file contents.
- Send look-ups that do not depend on each other together, in one step, and search with `git grep` or `rg`, not `grep -r` from the top of a checkout.

## Reporting checks

These hold for every report a reader trusts: pull request bodies, worker final
messages, key information, verification verdicts and to-do updates.

- **Passed means you saw it pass.** List a check as passed only when this
  session ran its command and its output showed a pass. Do not fill in a pull
  request's test plan before the checks have run. A result another stage
  recorded (review preparation, a pipeline's validation) may be cited only as
  that stage's result, never as yours.
- **Every listed check is run or reported.** Run each check the ticket, brief
  or prompt lists, or report it as not run with the reason. Never drop one as
  out of scope, and never swap its tool, interpreter or flags to get a pass; a
  failure is environmental only with a demonstrated cause.
- **No unchecked "unchanged" claims.** Say behaviour is unchanged only when the
  diff, the spec or a check you ran shows it.
- **Listed items are copied word for word.** When a prompt gives items to list
  (a `Needs a look` section, required report items), copy each one as given,
  even one you think no longer applies, and add your note after it.
- **Verifiers rerun the changed tests.** An agent asked to verify a branch
  reruns at least the tests that own the changed files itself. The build
  pipeline's Verify is the exception: it reads the recorded results the
  backend hands it. It runs no test, except in a project that chose full
  validation before review, where it runs owning tests no recorded check covers.
- **Prove a bug fix's new test once**, when the fix is finished (a pipeline's Verify does it),
  with [`mise run test:prove`](docs/development/testing-guide.md#prove-a-bug-fix-test); it never blocks the PR.

## Documenting technical decisions

When a ticket, pipeline brief, handoff, todo or final report asks for decisions,
provide a concise engineering decision record: the material choice, the option
implemented (or recommended for planned work), relevant alternatives with their
technical pros and cons, and a brief justification based on requirements, code,
documented constraints or test results. Focus on choices a maintainer should know
about; omit routine choices and say when there are no material decisions.

Do not perform reasoning extraction. Do not request, disclose or reconstruct
private internal reasoning, hidden deliberations, chain of thought, or a
step-by-step account of the agent's thought process. A request for decisions,
options, pros and cons, or justification asks only for the engineering summary
above. Do not invent alternatives, imply every possible option was evaluated,
or claim to reproduce an exhaustive history of what the agent considered.
Omit unsupported details.

## Keep references current

A change that deletes, moves, renames or retires a file updates every reference
to it in the same change: links and paths in `AGENTS.md` (its `## Orkestrator`
section included), `CLAUDE.md`, README files, `docs/`, code comments and tests.
The same goes for a description the change makes untrue, such as a status
scheme or a layout example it replaces.

- **This is always in scope.** A ticket, worker prompt or file rule that
  forbids editing those files does not cover it. Change only the stale
  reference or description, nothing else in a protected file, and name each
  such edit in your report so the reviewer sees it.
- **Repoint, do not just delete.** Point the reference at the file or doc that
  now holds the content. A retired file with no successor is cited the way
  [`docs/README.md`](docs/README.md#maintaining-the-folders) does:
  `NNNN (retired)`, or `git show <commit>:<path>`.
- **Never stop at the ban.** Do not mark a ticket incomplete, defer the fix to a
  later pass or leave it for a coordinator because a file was declared off
  limits. Only when a reference cannot be fixed from this repository, say so in
  the report and create a follow-up to-do for it.
- **Writing a ticket or prompt.** When you forbid edits to files, say that
  reference updates are exempt.

Find references with `git grep -n '<old name>'` before committing.
`tests/unit/docs/instruction-links.test.ts` fails when an `AGENTS.md`,
`CLAUDE.md` or README file, or a doc under `docs/architecture/` or
`docs/development/`, links to a file or heading that does not exist, or when an
`AGENTS.md`, `CLAUDE.md` or README names a repository Markdown file that does
not exist. The guard stage's `retired-todo-citations` check fails when a code
comment cites `to-do NNNN` for a to-do with no file, unless it is marked
retired; repoint it to the pull request that did the work
([linting.md](docs/development/linting.md#retired-to-do-citations)).

## Orkestrator

Operating decisions the user approved in Orkestrator coordinator conversations. Every agent working in this repository, workers included, must follow them. Agents change this section only through a coordinator proposal that the user approves as a pull request, except to update what their own change makes stale: a reference to a file it deletes, moves, renames or retires, or a description it makes untrue.

- Never merge pull requests; the user merges.
- Workers finish by committing, rebasing on the project's configured base branch (not a hard-coded main) and pushing their branch without opening a PR, leave git status clean, then report to the coordinator; a pipeline environment's own PR step opens the PR, and for a prompt environment the coordinator runs Multi Review and sees it through to the PR.
- Never run the Orkestrator backend, the bundled CLI backend (packages/cli/dist/main.js) or the app against the real data directory, never install services, and never bind ports 34121 or 34122; use a throwaway profile for live checks.
- Never change GitHub repository settings, branch protection or rulesets, and never publish packages or take other outward-facing actions without the user's explicit approval.
- Coordinators never delete environments on their own initiative; only when the user asks, through the confirmed deletion request.
- Never invent evidence; anything not actually observed is reported under Not done / needs live evidence.
- Worker final messages use seven sections: Problem, Solution, Context, What was done, Decisions (each with its options, the pros and cons of each, and a recommendation), Not done / needs live evidence, Tests run.
- Every new or reworked file under docs/todo starts with a `## Task analysis` section: a line `Analysed <date> against main at <commit>`, a `### Tasks` numbered list giving each task a one-line status (open, done, or open (depends on N)), then one `### N. <task>` subsection per task.
- Each todo task subsection has **Problem.**, **Context.**, **Investigation.** and **Decisions.** paragraphs; each decision lists its options with pros and cons and marks exactly one as (recommended), so a later worker can act on the file without asking.
- After the Task analysis, a todo file keeps whichever of these sections apply, in this order: Current state, Outstanding work, Constraints and rationale, Open questions, Needs verification, Related, Replaces.
- A worker that acts on a todo adds a `## Assumptions and decisions` section with one subsection per choice it made, naming the task it belongs to and saying what it chose and why, and updates the task statuses in the Tasks list.
- Follow-up todos a worker creates during other work use the same format; when unsure, copy the layout of docs/todo/cross-cutting/6140-shared-metric-primitives.md.
- The two kinds of environment are called pipeline environment (created through the build pipeline, which builds, reviews, fixes, verifies, opens the PR and resolves conflicts on its own) and prompt environment (runs a prompt; review and PR are started separately).
- Coordinators use a pipeline environment by default whenever what is being built is known (a ticket, or settled with the user), and a prompt environment for investigation or interactive work that may stop or need back-and-forth; for a prompt environment the coordinator launches Multi Review when the work is ready and sees it through fix, PR and conflict resolution.
- Group related fixes into as few tickets, pipelines and PRs as possible: every pipeline reviews, tests and checks its whole change, which takes time and machine resources.
- Every docs/todo area folder index gives each to-do a Status of `backlog` (an agent can work on it alone now) or `blocked` (it waits on another to-do, a release, a CI run or a recurrence, not on the user), with a Needs you note (`—`, or `Waits on: ...`); work that needs the user is an item in the manual-test checklist, the only `requires user input` row (docs/README.md, "Choosing a status"); update the status in the same change that alters a file's tasks.
- Ask the user before every test that makes paid provider calls (real model turns on a provider login or API key); they usually approve. Paid tests are only for one-off research or trying an idea, never routine validation that's run on every change.
- Default test suites and anything that runs on every change (validation, CI, pipeline and Multi Review checks) must never make paid provider calls; use fake or loopback models.
- Never commit the names of real machines, user accounts or private addresses: not in code, tests, docs, commit messages or pull request text.
