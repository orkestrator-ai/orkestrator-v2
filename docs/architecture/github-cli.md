# GitHub CLI

Status: Living — `apps/backend/src/core/git/github-cli-binary.ts`,
`apps/backend/src/core/git/github-cli-setup.ts`,
`apps/backend/src/core/git/github-credentials.ts`,
`apps/backend/src/core/git/github-git-credentials.ts`,
`apps/web/src/components/github/GitHubCliSetup.tsx`.

PR detection, reviews, project creation from GitHub, the clone browser and
the host GitHub token all go through `gh`. Orkestrator ships its own copy and
can sign it in without the user leaving the app.

## Which `gh` runs

The toolchain pins `gh` as a support tool (`PINNED_SUPPORT_TOOL_VERSIONS` in
`packages/toolchain/src/manifest.ts`) and installs it with the agent CLIs on
macOS and Linux, arm64 and x64. How the pin is selected and bumped is in
[upgrade-agents.md](../development/upgrade-agents.md) § Support tools.

- **Backend calls.** At startup the backend resolves the managed binary once
  into its runtime (`runtime.gitHubCli.pin`, a `GitHubCliSelection`), and
  every host-side call runs `gitHubCli(selection)` with that backend's
  selection: the token read (`getHostGitHubToken`), the PR monitor, reviews,
  project creation and the clone browser. Two backends in one process each run
  their own (`backend-runtime.md`). Without a managed copy (Windows, or a
  failed toolchain download) it falls back to `gh` on `PATH`.
- **Terminals and agents** find the managed copy first on `PATH`.
- **Containers** use the image's distribution `gh`, which is not pinned.
- Every host copy shares gh's own configuration and stored login (Keychain or
  `~/.config/gh`), so signing in once covers all of them.

`check_github_cli` uses the same `checkHostTool` as the agent CLIs
(`host-tools.ts`): the managed copy first, then `PATH`. An agent-test profile
sees only its provisioned copy, never a host install on `PATH`.

## Status

`get_github_cli_status` returns:

| Field | Meaning |
| --- | --- |
| `installed` | `checkHostTool(context, "gh")` |
| `authenticated` | `gh` holds a login for github.com that github.com did not refuse; always false when not installed |
| `signIn` | What github.com said about that login: `state` is `working`, `expired` or `not-checked`, with `checkedAt`. Absent without a login |
| `canSignIn` | Installed, and the runtime is not an agent-test profile |
| `reminderDismissed` | The global `githubCliReminderDismissed` flag |

`gh auth token` prints a stored token however old it is, so the status also
asks github.com, with `gh api rate_limit` (`github-sign-in-check.ts`, held on
`runtime.gitHubSignIn`). Only a 401 makes `authenticated` false. Without a
network, or when `gh` fails in another way within five seconds, the login
stays `authenticated` and `signIn` is `not-checked`, so working offline does
not ask for a new sign-in. An accepted answer is kept for ten minutes and any
other for 30 seconds, per login. An agent-test profile never asks.

## Sign-in

`start_github_cli_login`, `get_github_cli_login` and `cancel_github_cli_login`
split the sign-in into start, poll and cancel, like agent account sign-in: it
waits on the user and must not hold a request open. One sign-in runs at a
time; a second start returns the pending one.

The backend runs `gh auth login --web --hostname github.com` through the agent
account login driver (`beginAgentAccountLogin`, kind `"github"`; see
[agent-accounts.md](agent-accounts.md) § Login). Without a terminal, `gh`
prints a one-time code and `https://github.com/login/device`, then exits once
the user approves. `parseGitHubDeviceLoginOutput` extracts both. The device
code lasts 15 minutes; the login is given 16.

- `GH_TOKEN` and `GITHUB_TOKEN` are removed from the login's environment.
  `gh` refuses to store a login while either is set, and a token the backend
  inherited is not the login being created.
- `open`/`xdg-open`, `BROWSER` and `GH_BROWSER` resolve to a no-op shim
  (`envWithoutBrowser`), so nothing opens on the host. `BROWSER` and
  `GH_BROWSER` hold a bare command name: `gh` splits them on spaces, and the
  shim's path contains one on macOS. `gh` itself opens a page only when it runs
  in a terminal, which this sign-in never gives it.
- The client opens the page, with `openInBrowser`: the desktop shell, or
  `window.open` in a browser. The backend's `open_in_browser` is used only by a
  window without either whose backend is on the same computer. A backend on
  another machine is never asked; the client then shows the address to copy.
  The command stays registered for older clients.
- Backend shutdown cancels a pending sign-in (`BackendRuntime.shutdown`), so
  its `gh auth login` child does not outlive the backend, including one that
  has not printed its code yet.
- `gh` stores the token where it always does. The backend never reads the
  token during sign-in, and the CLI output is never logged.
- An agent-test profile isolates the host's GitHub configuration, so
  `startGitHubCliLogin` refuses to run there.
- A [portable worker](portable-worker.md#github-access) refuses sign-in too
  (`canSignIn` is false and `start_github_cli_login` is refused for every
  caller). It gets GitHub access only from a command node that trusts its
  host.

## Startup reminder

On startup the renderer reads the status. When `gh` is missing, or signed out
and `canSignIn`, and the reminder is not dismissed, it shows a non-blocking
dialog (`App.tsx`):

- **Sign in to GitHub** hosts `GitHubCliSetup`: the code and the page's
  address, each with a copy button, **Open sign-in page** (`SignInDetails`),
  and a waiting state until `gh` exits. The close
  button reads **Not now** until sign-in succeeds, then **Done**.
- **GitHub CLI not found** (no managed copy and nothing on `PATH`) shows
  install commands, **Install instructions** and **Check again**.
- Closing the dialog dismisses it for the session. Ticking **Don't remind me
  again** first turns the reminder off for good, for both variants.

The opt-out is `githubCliReminderDismissed` in the global config, so it
applies to every window and browser client. Only
`set_github_cli_reminder_dismissed` writes it, through its own queued config
mutation. Every settings save carries the stored value forward, as it does for
`worktreeLocations`, so the settings form can neither clear nor overwrite it.

Settings → GitHub authentication shows the same `GitHubCliSetup` under **Use
host GitHub CLI credentials** while that switch is on. With the reminder
dismissed and `gh` signed out, it says so and offers **Remind me at startup**.
Missing-`gh` errors from project creation and the clone browser point there.

## Selected credential

**Use host GitHub CLI credentials** (`useHostGitHubCredentials`, on unless set
to false) selects the credential for backend GitHub API calls and host `gh`
operations (including clone discovery, repository creation, PR detection,
reviews, merges and branch deletion). Containers have their own setting; see
[Container credential](#container-credential).

- **Host mode** reads the stored `gh auth login` account. Both host token lookup
  and authenticated host `gh` subprocesses remove inherited `GH_TOKEN` and
  `GITHUB_TOKEN`, including overrides in caller-provided environments. Other
  environment settings are preserved.
- **PAT mode** uses the trimmed stored personal access token (`githubToken`),
  which is [plaintext at 0600](storage.md#provider-secrets-at-rest).
  Host `gh` subprocesses receive it as `GH_TOKEN`; inherited token variables
  cannot override it. A missing, empty or whitespace-only PAT makes authenticated
  operations fail with a Settings action before invoking `gh`; there is no host
  account fallback. API resolution likewise reports the selected token as
  unavailable.
- **Project clone and initial push** use the selected host login or PAT. Their temporary
  Git configuration clears host credential helpers and installs an HTTPS helper
  that only supplies credentials for `https://github.com`. An exact per-transfer
  URL rewrite supports SSH remotes chosen by the host's `gh` configuration.
  The token is passed through the subprocess environment, never command arguments
  or a saved remote URL. The helper ignores store/erase requests, so host
  credential stores are not modified. Without a host login, Git can still clone
  public repositories or use working SSH keys or Git helpers. If Git cannot
  get HTTPS credentials, the error points to sign-in and the PAT setting.
  On a [portable worker](portable-worker.md#github-access), it points to
  the worker’s GitHub trust and sync status on the command node instead.
- **Existing checkouts** can fetch from several remotes in one command. In host
  mode the backend first checks that the selected `gh` has a login. If it does,
  the transfer replaces the host's `https://github.com` credential helpers with
  a temporary one that reads the login with `gh auth token` only when Git
  requests credentials. No host helper is asked first or receives the token to
  store, and the token stays out of the parent Git process and repository
  hooks. If `gh` is signed out, the host's own helpers (keychain, credential
  manager, store) stay in charge, so a working Git login for github.com keeps
  working. Other hosts and SSH remotes always keep their own authentication: an
  SSH origin, including one `gh repo create` or an SSH clone URL recorded during
  project setup, still needs a working SSH key for later fetches. Existing
  checkouts never use the PAT: in PAT mode they use only the host's Git
  authentication and report Git's own error, and in host mode a github.com
  sign-in failure suggests `gh auth login` or a Git credential helper, never
  the PAT setting. Portable workers direct the user to the same per-worker
  trust setting as a clone.

`git/github-credentials.ts` owns credential selection, host token lookup and the
host `gh` environment. `git/github-git-credentials.ts` adapts these credentials for project
Git transfers. `get_container_github_credential_status` reports the containers'
source and whether it has a token. The in-app sign-in only writes the host `gh`
login; signing in does not replace a PAT or change the selected mode.

## Container credential

**GitHub access for containers** (`containerGitHubCredential`) selects what
containers receive, independently of the backend's credential. An agent in a
container can read what it receives and use it over GitHub egress, which every
restricted container keeps, so this is a decision about every repository the
credential reaches.

| Value | Containers receive |
| --- | --- |
| `none` | Nothing. A new install's default. The host login is not read at all. |
| `pat` | The stored `githubToken`. |
| `host-cli` | The host's `gh auth login` token. Settings warns about its scope while selected. |

A config stored before this setting existed has no value, and is migrated once
to what its containers were already getting: `host-cli` if it used the host
login, `pat` if not (`storage/shared-config.ts`). Absent in memory means `none`.
A value that is present but unknown also means `none`.

Without a credential a container reaches public repositories only. Private
clones and pushes fail, and so do the backend's `gh` calls inside it: the PR
monitor, reviews and a pipeline's PR step. Creating a container warns first.

The token goes to the owner-only `/tmp/orkestrator-ai/github-token`. An image
with the `github-git-credential` capability has a Git credential helper,
`orkestrator-git-credential`, that answers from that file on each request, for
`https://github.com` only, so the token never enters `~/.gitconfig` or `origin`
and a rotated or cleared token applies at once. The helper is configured for
`credential.https://github.com`, with an empty value first to drop any helper a
copied host config names for GitHub, plus a token-free rewrite that carries
`git@github.com:` remotes onto HTTPS. `workspace-setup.sh` installs it again
after clearing `credential.helper`, because an empty value later in the file
would switch it off. `syncRuntimeGitHubCredential` picks the form from the image
manifest: an older image, or one the backend cannot read, keeps the rewrite with
the token in it. Every sync removes such a rewrite when it is not writing one,
and takes a token out of an `origin` an earlier clone left behind, which a
preserving rebuild would otherwise carry forward.

The helper removes copies of the token, not access to it: the agent can still
read the file.

## Tests

- `apps/backend/src/core/git/github-credentials.test.ts` — inherited-token isolation,
  fail-closed missing PATs, host token lookup, selected-token resolution, the
  independent container credential and its status.
- `apps/backend/tests/commands-container-exec.test.ts` — the credential helper
  through real `git credential fill`: token out of the config, rotation, other
  hosts, setup ordering, a copied host helper, withheld sessions and old `origin`s.
- `apps/backend/src/core/git/github-cli-operations.test.ts` — selected credentials
  through PR detection/check queries and local review, merge and branch-delete
  runners, including caller-provided environments.
- `apps/backend/src/core/git/github-project-credentials.integration.test.ts` — project
  registry creation and discovery followed by private clone/push with distinct
  host/PAT identities, real Git pack transfers through an isolated fake HTTPS
  transport, helper scoping and token-free saved remotes.
- `apps/backend/src/core/git/github-clone-browser.test.ts` — selected PAT discovery
  and missing-PAT refusal before invoking `gh`.

- `e2e/agent-testing/github-sign-in-electron.spec.ts` (`mise run
  test:agent:electron`) — a real desktop client connected to a second backend
  with a fake `gh`: the page opens on the client and nothing opens on the host.
- `apps/backend/src/core/git/github-cli-setup.test.ts` — status, the login
  environment, the device flow, cancellation and the agent-test refusal.
- `apps/web/src/components/github/GitHubCliSetup.test.tsx` and
  `e2e/GitHubCliSetup.spec.ts` (fixture route `/github-cli-setup`).
- `RUN_LIVE_TOOLCHAIN_ARTIFACTS=1 bun scripts/verify-toolchain-artifacts.ts
  --tool=gh` verifies the four pinned archives.
