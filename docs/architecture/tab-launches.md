# Tab launches and focus

Status: Living — when a tab appears and when it takes focus.

## The rules

1. **A tab a user launched has focus at once.** It does not wait for the backend.
2. **A tab created any other way does not take focus.** An agent, a coordinator
   or the CLI opening a tab leaves the user where they are.
3. **The setup terminal is the first tab**, and exists only when setup has
   something to show. With no setup script there is no terminal to lose.
4. **A launch with an opening prompt shows its agent tab at once**, in front of
   the setup terminal, with the prompt on screen and setup progress in its status
   row. The provider starts, and the prompt is sent, when setup finishes.
5. **Otherwise, when setup finishes, the job tab launches and takes focus**,
   unless the user has opened another tab since setup started.
6. **⌘T always opens a tab**, wherever focus is, except while setup runs.

## Who owns what

The backend owns every tab: whether it exists, where it lands and what it shows.
The renderer owns one fact about a backend-owned launch, that the user launched
it from here, and that lives in `tabLaunchStore`, never in the pane layout.

| Piece | File |
| --- | --- |
| A launch, from press to arrival | `apps/web/src/lib/tab-launch.ts` (`beginTabLaunch`) |
| What is on its way | `apps/web/src/stores/tabLaunchStore.ts` |
| Placeholder tab and shimmer outlines | `apps/web/src/components/pane-layout/TabLaunchShimmer.tsx` |
| Focus when the tab arrives | `requestPaneTabActivation`, `flushPaneTabActivation` (`pane-layout-authoritative.ts`) |
| The setup tab | `ensureSetupTab` (`storage/sessions.ts`), published by `commands/environment.ts` |
| The job tab and its handoff | `ensureStartupNativeAgentTab`, `ensureTerminalJobTab`, `ensureBuildPipelineTab` |
| ⌘T | `new-agent-tab` in `APP_SHORTCUTS`; see [keyboard-shortcuts.md](keyboard-shortcuts.md) |

## A user's launch

For Git workflows the renderer chooses a temporary placeholder id. The
backend returns the durable tab id and the placeholder hands off focus
if the user has kept it. For launches that take a renderer-selected id the
placeholder and the tab share that id.

1. `beginTabLaunch` adds the launch. The strip shows a focused placeholder, the
   pane shows shimmer outlines, and the tab that had focus stands down.
2. The backend writes the tab early. When the layout carrying it is installed the
   real tab replaces the placeholder, already focused.
3. The outlines stay over the tab until the request answers, because until then
   the session may not exist and the tab would look empty and ready to type in.

The request does not ask the backend to select the tab. Selection would race a
click the user made while the launch ran, and in a browser client, which adopts
the backend's selection, the launch would win. A launch that lands in a tab it
reused (an open Resolve tab) answers with that tab's id, and that tab takes focus.

Picking any other tab cancels the launch's claim on focus
(`cancelTabLaunchFocus`), and the tab arrives in the background. Picking its
placeholder takes the claim back.

Launches live outside React, so one survives its button unmounting or the user
switching environment. Each environment holds a bounded number, and an answered
launch whose tab never arrives is dropped after a grace period.

`claimTabLaunch` stops a double press. The claim outlasts a double press even
when the request answers first (Run's can answer in 50 ms), and a failed launch
releases it at once so it can be retried. The action names the chosen agent, so
picking a different one is a new launch.

## Environment start

`ensureSetupTab` runs when repository preparation streams output (a container's
clone) or just before setup commands run, so an environment with neither never
has the tab. It takes focus unless the user already has a tab of their own open,
or the startup agent tab of a launch with an opening prompt is selected.
Until a tab exists the renderer shows outlines (`EnvironmentTabsShimmer`) and adds
nothing itself, except for a launch with an opening prompt: then it draws the
prompt (`LaunchPromptPending`) laid out as the agent tab will show it, through
worktree creation and container allocation. Once Docker assigns a container ID,
the user can switch between the prompt and the container logs. If the preview
chunk fails, the creation progress or logs stay usable.

A native launch with opening prompt text publishes its job tab, locked to its
agent and selected, as soon as the reconciler sees the launch, before setup has
settled. The early pane and its native execution reservation commit together.
Platform and execution mode edits apply to future launches. Closing this pane during setup leaves
it closed while the opening dispatch still runs in the background once setup
is ready. Selecting the setup terminal after the early pane appears also keeps
that selection when the provider session is bound.
The tab draws the prompt and shows setup progress in its status row
(`LaunchSetupStatus`: "Running environment setup script…", a link to the setup
terminal, and Skip setup wait), and the same transcript then shows "Launching
<agent>…", the agent's thinking and its response, so nothing is swapped out when
setup finishes. Its composer is disabled until then, so nothing is sent ahead of
the opening prompt. A failed or held setup falls back to the setup surface with
its recovery controls. A setup failure that cancels the launch retires the
prompt preview. Retrying or skipping setup in that case leaves the original
text available through the environment's **Copy initial prompt** action.

A native launch without prompt text, including one with only attachments,
publishes its job tab after setup settles, which keeps the setup terminal in
front while it works.
Either way its agent is addressable before that: the mailbox directory lists
`startup-agent` for an environment with a pending launch, so mail sent during
setup waits for it.

The handoff is decided twice, once per kind of client, and both read the same
rule: focus moves only from the setup terminal. The backend applies it to the
shared selection (`selectedTabIsSetupHandoffSource`). An Electron window owns its
selection, so it applies it when the job tab first arrives
(`applyStartupAgentSetupHandoff`), which also makes the handoff a one-shot.

`completeEnvironmentSetup` asks for the launch directly, and a request that lands
during another reconcile pass runs once more after it. That pass may have read
the environment before setup finished, and the sweep is two seconds away.

## Titles

`NativeAgentSessionTitles.resolve` never returns a provider's placeholder
("Agent Session"). A body-free state read has no first message to offer, so
answering with the placeholder overwrote the title the last transcript read had
shown, and the tab flapped between the two.
