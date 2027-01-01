# Agent accounts

Status: Living — `apps/backend/src/core/agent-accounts*.ts`,
`apps/backend/src/core/agent-sign-in-status.ts`,
`apps/web/src/components/settings/AgentSignInCard.tsx`,
`apps/backend/src/core/local-server-runtime.ts` (per-bridge launch facts),
`packages/protocol/src/agent-accounts.ts`,
`apps/web/src/components/settings/AgentAccountsSection.tsx`,
`apps/web/src/components/settings/account-machine.tsx`,
`apps/web/src/components/settings/machines/MachineAgentAccountsSection.tsx`,
`apps/web/src/components/layout/AgentInfoAccountSection.tsx`,
`apps/backend/src/core/agent-sign-ins.ts`,
`apps/backend/src/core/agent-accounts/auto-switch.ts`,
`apps/backend/src/core/native-agent/usage-limit-resend.ts`,
`apps/backend/src/core/native-agent/usage-limit-resume.ts`,
`packages/protocol/src/usage-limit-resume.ts`,
`packages/protocol/src/agent-account-auto-switch.ts`,
`packages/protocol/src/agent-account-shared-usage.ts`,
`apps/backend/src/core/agent-accounts/usage-sharing.ts`,
`apps/backend/src/core/agent-accounts/shared-usage.ts`,
`apps/backend/src/core/nodes/node-usage-sync.ts`,
`apps/web/src/components/settings/UsageReading.tsx`;
`apps/backend/src/core/opencode2/provider-login.ts`,
`packages/protocol/src/opencode-provider-auth.ts`,
`apps/web/src/components/settings/OpenCodeProvidersSection.tsx`.

Claude and Codex can each hold more than one login. The user sees each
account's plan usage and picks which one agents run on. Switching is global
per platform: there is one active Claude account and one active Codex account,
and no tab, environment or settings tier records an account. Accounts never
run side by side in one platform, so bridge keys, tab records and the agent
settings tiers are unchanged by accounts.

Every machine (node) keeps its own accounts and its own active account per
platform; see [Machines](#machines). To-do 0003 (accounts and sign-in) was
retired on 2026-11-13 and its evidence summarised under
[Qualification](#qualification); to-do 0722 (per-machine accounts) was
retired on 2026-11-10. The live checks still waiting on a person are in the
[manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md).

## Account directories

Each added account is its own provider configuration directory:

```
<dataDir>/agent-accounts/claude/<id>/   CLAUDE_CONFIG_DIR for that account
<dataDir>/agent-accounts/codex/<id>/    CODEX_HOME for that account
```

The implicit `default` account is the host login (`~/.claude`, `~/.codex`).
It has no directory of its own, cannot be removed, and launches exactly as it
did before accounts existed: `CLAUDE_CONFIG_DIR` and `CODEX_HOME` stay unset.
Ids are lowercase UUIDs because they name a directory. A platform holds at
most 16 added accounts (`MAX_AGENT_ACCOUNTS_PER_PLATFORM`).

Adding an account refuses a login already listed, the host login included. The
host login can still become a duplicate afterwards, because it is whatever the host
directory is signed in to: signing the host in to an added account's login (with
`/login` in a terminal, say) leaves two entries for one allowance. Both stay in the
registry, and automatic switching treats them as one login. The views show them once
(`groupAgentAccountLogins` in `@orkestrator/protocol/agent-accounts`): signed-in
entries with one email become a single row named by the added entry, marked
"Also the host login", that switches to the added entry and shows whichever of
their usage readings is freshest. A signed-out entry stays its own row so it can be
signed in again or removed.

The registry is `agent-accounts.json` (`agent-accounts/store.ts`): accounts,
the active id per platform and a per-platform `loginGeneration`. It is kept
out of `config.json` because the renderer writes the whole global config back
and would overwrite a list it never edits. It holds no credential.

### Shared entries

Only the login differs between accounts. `prepareAgentAccountHome` runs before
every launch and links everything the user authored, and every transcript,
back to the host directory, so a conversation started on one account resumes
on another:

- Claude (`CLAUDE_SHARED_ENTRIES`): `settings.json`, `settings.local.json`,
  `CLAUDE.md`, `agents`, `commands`, `skills`, `plugins`, `hooks`, `rules`,
  `output-styles`, `keybindings.json`, `projects`, `todos`, `file-history`,
  `plans`, `history.jsonl`.
- Codex (`CODEX_SHARED_ENTRIES`): `config.toml`, `AGENTS.md`, `skills`,
  `rules`, `prompts`, `hooks.json`, `plugins`, `sessions`,
  `archived_sessions`, `session_index.jsonl`, `history.jsonl`. SQLite state is
  never linked: SQLite creates its `-wal`/`-shm` sidecars next to the path it
  opened, so a linked database would be written from two directories.

Every shared entry that is a directory (`SHARED_DIRECTORIES`) is created on
the host when missing, so an account's first transcript, saved plan or skill
does not grow a private copy. Files are not: an empty `settings.json` or
`config.toml` is not the same as a missing one. A directory an account already
created while the host had none (before this rule, or from a CLI racing the
launch) is moved to the host and linked. It is never merged into a host
directory that exists. Directories containing relative symlinks are kept
private, because moving them can change the links' targets. This guard is
conservative even for apparently internal links, whose resolution may pass
through other symlinks. A directory that cannot be inspected or moved is also
kept private, and an empty host directory is created for other accounts.
If a required host directory is occupied by a regular file or dangling symlink,
that entry is left intact and not linked; preparation continues with the other
entries and preserves any private account copy.

`linkSharedEntries` is otherwise conservative: a regular file already in the
account directory is left alone, because a CLI that saves by atomic rename
replaces the link with one, and that content is the account's now. A link
whose host target has gone is removed. Such an entry, and a directory that
could not be moved, is reported rather than re-linked: `privateSharedEntries`
lists it, `listAgentAccounts` returns the names as the
account's `privateEntries`, and its row in Settings says the entry is no longer
shared with the host login. Re-linking would race a CLI still writing it.

Claude's `.claude.json` is per account, because it holds `oauthAccount`. Once
`CLAUDE_CONFIG_DIR` is set it is also the only place Claude reads user- and
local-scope MCP servers from. `syncClaudeAccountSettings` therefore copies
`mcpServers`, `hasCompletedOnboarding` and each project's MCP, trust and
allowed-tools keys from the host file before every launch. It holds Claude's
own `.claude.json.lock` directory lock while it does, and never touches the
account's own keys. The copy replaces the account's `mcpServers`, so a server
added inside an account home (`claude mcp add` in an account's terminal) is
overwritten; the MCP editor says so on Claude's user and private-local
sources while an added Claude account exists.

The bridge keeps reading the host file (`homedir()/.claude.json`) at every
turn and hands its servers to the running CLI, so an MCP editor save reaches a
running account session on its next message. The CLI itself loads the
account's copy only when it starts, and a bridge starts many CLIs (one after
each idle close), so the MCP editor also refreshes every account's copy after
each save of the host file (`mcp-management/claude-account-copies.ts`). When
the copy's source is the file the bridge reads, the backend also sets
`ORKESTRATOR_CLAUDE_ACCOUNT_HOME` to the account directory; the bridge then
reports a server only the copy names (`claudeAccountOnlyMcpServerNames`) as
stale from launch and refuses its tools, so removing a server that a copy
still names is never reported `applied` while the account's CLI runs it. Proven on the pinned CLI, without
credentials, by the `account` case of `mise run verify:claude:mcp-live`.

Credentials are never copied between account directories. Refresh tokens
rotate, so a copy goes stale as soon as the original refreshes.

## Switching

`set_active_agent_account` records the choice; nothing is killed. The next
`start_local_<agent>_server_cmd` for an environment asks
`localBridgeIsOnActiveAccount` whether the running bridge was launched on the
active account (`LocalServerRuntime.launchedAccountId`, recorded by
`adoptProcess` at launch). An idle bridge on another account is
replaced. A bridge with observed live work keeps running on the old account
until it is idle. The replacement resumes its sessions from the shared
transcripts on the next prompt.

The replacement also needs the bridge's own record of which thread each tab is
on. Claude's bridge keeps those under HOME (`~/.claude/orkestrator`), which no
account changes. Codex's keeps them under `CODEX_HOME/orkestrator-bridge`, so
on an added account `applyActiveAgentAccountEnvironment` also sets
`CODEX_BRIDGE_STATE_DIR` to the host login's `orkestrator-bridge`. The bridge
(`codexBridgeStateDir`) keeps session records, dispatch journals, session
titles, change evidence and command-change journals there; its model cache and
app-server pid file stay under the account's own `CODEX_HOME`, because they
belong to the login. Titles, command-change badges, change evidence and a
dispatch journal an account wrote in its own directory before this
(2026-10-26) are adopted once when a bridge on it starts
(`login-state-adoption.ts`), never replacing what the shared directory already
holds; nothing reads the account's directory after that. Its session records
are not adopted: they expire after seven days. Without this, a tab whose
bridge was replaced after a switch showed "Unable to connect to Codex" and
**Retry** opened an empty session.

`applyActiveAgentAccountEnvironment` sets `CLAUDE_CONFIG_DIR` or `CODEX_HOME`
for an added account. It also strips inherited bearer credentials
(`INHERITED_CREDENTIAL_ENV`: Anthropic, Claude OAuth, OpenAI and Codex keys),
which the CLI would otherwise prefer over the account's own login.

An account cannot be removed while it is active, while a live local bridge was
launched on it, or while a terminal opened on it is still running. Removal
deletes its directory and, on macOS, its Keychain entry.

When the backend refuses a switch, rename, removal or automatic-switching
change, Settings shows the refusal above the list and reads the list again. An
account that no longer exists (`Unknown agent account`) therefore loses its
row. If the list cannot be read, the row stays, but its usage line does not
repeat the refusal.

## Login

`start_agent_account_login` drives the provider CLI's own login from the
backend (`agent-accounts/login.ts`). One sign-in runs at a time across both
platforms. The renderer polls `get_agent_account_login`, opens the URL itself,
and sends Claude's code with `submit_agent_account_login_code`.

- **Claude:** `claude auth login` with `CLAUDE_CONFIG_DIR` set. It prints the
  authorize URL and reads the pasted code from stdin. `open`, `xdg-open` and
  `BROWSER` resolve to a no-op shim (`envWithoutBrowser`) so the CLI never
  opens a browser on the backend's desktop.
- **Codex:** `codex login --device-auth` with `CODEX_HOME` set. It prints a
  verification URL and a one-time code and exits once approved. Device code
  avoids the browser flow's fixed `127.0.0.1:1455` callback.

The CLI owns the OAuth exchange and writes the credential where it always does
for that directory. The backend never sees the token, and CLI output is
bounded and never logged. A login is given 16 minutes; Codex's device code
lasts 15.

When the CLI exits unsuccessfully, the failure names the CLI's own reason
(`loginFailureMessage`): the last output line that reads as a failure, with
any line holding a URL or a device code skipped and anything token-shaped cut
out. It goes only to the client that asked, in `AgentAccountLoginProgress.error`,
and adds what to do for a locked macOS keychain or a code from another
attempt. Without a recognisable line it stays `exit code <n>`.

A login that resolves to an identity already listed, including the host
login, is refused and its directory removed. So is any failed or cancelled
add.

The same driver signs in the host GitHub CLI (kind `"github"`; see
[github-cli.md](github-cli.md)).

### Signing in from a client on another machine

The page always opens on the client, never on the machine being signed in.
Every sign-in shows the same block (`components/sign-in/SignInDetails`): the
one-time code, the page's address as text, **Open sign-in page**, and a copy
button for each. `openInBrowser` rejects when the client cannot open a page,
and the block then says to copy the address; it asks the backend to open one
only when that backend is on this computer. Other links use
`openPageOrShowAddress` (`lib/open-page.ts`), which shows a page's address when
it cannot be opened. Every failure is logged without the address: as `web.page`
`open-failed`, or, for a link in a terminal or a message, under that area's own
event (`openPageShowingAddress` shows the address and rejects, so the caller
can log it).

| Sign-in | From a client on another machine |
| --- | --- |
| GitHub, Codex, Cursor, Grok | Works: a code or approval in any browser |
| Claude, Antigravity | Works: the page shows a code to paste back |
| Pi | Works: a code, or the final address pasted back |
| OpenCode | A device-code method or an API key works. A method whose page returns to `127.0.0.1` cannot (`openCodeSignInReach`), and the form says so before it is started |
| An MCP server from the agent panel | May not: the last page returns to the machine the server connects from. The panel says so while a server offers a sign-in |

Grok, Pi and Antigravity also have a terminal sign-in, which opens the page on
the machine the terminal runs on. For a session outside a container on another
machine, the tab, the pipeline card and the agent panel offer the Settings flow
instead (`signsInThroughMachine`, `MachineAuthRecovery`), and Claude's card
drops **Use a terminal instead**. On the machine itself the terminals stay.

A sign-in for these three starts only after its machine has said that it can
run one. `get_agent_sign_in_status` answers with `hostSignIn: { available,
reason? }`, decided by the same checks that `start_host_provider_login`
repeats (`relocatedStoreReason`, `pageLaunchReason`), and the client shows the
reason instead of the controls. While the answer is on its way or cannot be
read, `MachineAuthRecovery` offers no sign-in, only **Check again**. A host too
old to answer:

- reports a `terminal` route if it also predates the Settings flow, and the
  card names the terminal command (for Pi, with the `/login` that follows it);
- otherwise signs Pi and Antigravity in as before, but not Grok from a client
  on another machine, because an older Mac lets Grok open its page there
  (`machineSignInBlock`). The card says to update that machine or to run
  `grok login --device-auth` in a terminal on it.

### Signing an account in again

`start_agent_account_login` with `reauthenticate: true` (Claude and Codex) renews
the **active** account, host login or added, instead of creating one.
`reauthenticate_agent_account` (`platform`, `accountId`) renews the named
account the same way without making it active; Settings offers it as "Sign in"
on a signed-out Claude or Codex account's row and shows the browser step on that row. It
is a separate command rather than an `accountId` on `start_agent_account_login`
because a node that predates it would ignore the key and renew the active
account; it answers this command `unknown-command` instead, which the client
reports as "update this machine". A renewal already running for one account
answers a repeat request for the same account and refuses one for another.
Codex uses its device code flow for both default and added accounts.

1. `claude auth login` or `codex login --device-auth` runs against a temporary directory,
   `<dataDir>/agent-accounts/.reauth/<operationId>`, so a failed or cancelled
   attempt never touches the existing login.
2. The new login must be signed in, carry an identity, and not belong to the
   host or another listed account.
3. `promoteCodexLogin` atomically replaces only `auth.json` in the owning home and restores the previous file on a failed registry commit. `promoteClaudeLogin` writes the credential and `oauthAccount` into the
   account (its `.credentials.json`, its `.claude.json`, and its Keychain
   entry when one exists) under the registry lock. If persisting the registry
   fails, the previous login is restored.
4. The stored identity is refreshed. A label that was only the old email
   follows the new one. The platform's `loginGeneration` is set to the
   operation id, and the account's usage cache is dropped.

An agent-test profile refuses to renew the host login, because it may only
read the host login its harness granted.

Every bridge that may hold the previous login is then flagged:

- Live local Claude and Codex bridges are flagged (`LocalServerRuntime.markLoginStale`).
  `localBridgeIsOnActiveAccount` treats a flagged bridge as being on another
  account, so it is replaced the next time it is used while idle; a busy one
  finishes first.
- When containers share the host login (`useHostClaudeCredentials` on), every
  container environment is flagged
  (`LocalServerRuntime.markContainerLoginStale`).
  `reconcileContainerAgentAccount` then pushes the new login in and replaces
  the idle in-container bridge even when its marker already matches. A bridge
  that misses the health check is stopped too, unless it is certainly gone: a
  slow one would otherwise be reused on its old login. The
  in-process flag is only a hint: the durable `loginGeneration` in the
  container marker catches a renewal missed across a backend restart.

A container with its own isolated login is not touched; it is still signed in
from a terminal inside it.

The UI is `ClaudeAuthRecoveryCard`. It shows under a Claude authentication
error in the transcript, and pinned above the composer while Claude's `Not
logged in · Please run /login` reply is the latest exchange or Claude reports
`authentication-required` readiness (below). It reuses the settings pane's
link-and-code panel and resumes a sign-in already running. When the card
answers `Not logged in`, a successful sign-in sends the refused prompt again,
from whichever client signs in and whether or not the tab is open. Claude ran
nothing for that prompt, so sending it again cannot repeat work. A turn whose
login failed part-way (Claude's `Failed to authenticate. API Error: 401 …`
reply after it had already worked) is not repeated: the sign-in asks the
session to continue from where it stopped (`SIGN_IN_CONTINUE_PROMPT`) under the
same controls, and also when the prompt is older than the rows the check reads.
The backend owns
this (`native-agent/sign-in-resend.ts`): it remembers each accepted plain prompt
in memory, exactly as sent, because Claude's transcript stores an attached image
as inline data rather than its path, and records it durably on the session
(`signInResend`) only when the turn ends in the notice. An accepted later dispatch
clears it in the same write. The sign-in sends it once, under a request id derived
from the refused one, only while the notice is still the latest exchange.
A focused draft in that tab pauses the resend. The backend checks focus again
just before sending and resumes on an activity sweep after focus leaves or the
hold expires. The deferral records the completed sign-in on the held prompt
(`signedInAt`), so a restarted backend still resumes it, and a read that fails
before the prompt is taken is retried with backoff (2 s doubling to 60 s), as is
an environment that was stopped at release. Once the prompt is taken it is
never retried automatically. Saved text stays intact. An ambiguous resend parks for the user
like any other dispatch. The
card promises the resend only when `get_native_agent_sign_in_resend` says the
backend holds the prompt (that read joins a turn-end check for the same
candidate, so asking as the refusal lands cannot answer a false "no"), and
otherwise asks the user to resend, as it does after a
backend restart lost the memory, for a terminal sign-in (the backend does not see
one) and for a container with its own login. Its compact form,
`ClaudeAccountSignInAction`, is the **Sign in to Claude** action on the Agent
Info account card and on the Claude settings sign-in card. Claude's bridge
hint names those cards rather than a terminal; its route kind stays
`terminal`, because the CLI's own `/login` is still the fallback they offer.

### Signing in from a failed pipeline step

A pipeline step its provider refused for want of a login shows a sign-in card
at the end of its transcript in the pipeline view (`PipelineSignInCard`, under
`PipelineSessionTranscript`), whenever the pipeline offers **Retry failed
step** or **Retry reviewer** for it. A pipeline on a leaf is shown in that
leaf's scope, so the sign-in renews the leaf's login, not the command node's.
The card hands the step's retry control to the sign-in, since there is no
prompt to resend.

`stepSignInNeed` reads the stored transcript before display conversion, so a
structured failure reason or an error status part can identify the failure.
Claude's login refusal reply also counts. The latest exchange governs recovery.
For a refusal with no transcript row, the card uses the selected reviewer's or
stage's own error, or a pipeline error attributed to that session. An ambiguous
401 from source control or the bridge transport does not ask for a provider
sign-in. The card replaces the matching transcript row's sign-in action while
it is visible.

| Provider | Sign-in in the card | Retry |
| --- | --- | --- |
| Claude | `ClaudeAuthRecoveryCard`, renewing the machine's active account | Automatic for the successful account login started from that card. A terminal sign-in or an account login started elsewhere uses the Retry button |
| Shared containers other than Claude | Machine login as described below | Manual, except Codex after its sign-in and bridge check |
| Codex, Cursor (local or isolated) | The tab's in-card sign-in through the step's bridge (`begin_native_agent_sign_in` with the step's session key; device code on a remote connection) | Automatic after a confirmed signed-out, needs-auth or expired status changes to signed in with no pending operation. Use Retry if the bridge cannot confirm the change |
| OpenCode | The refused model provider's own sign-in (`OpenCodeAuthRecoveryAction`); without a known provider, Settings locally or `opencode auth login` in a container's terminal | Automatic after a local provider sign-in. For a container, retry after delivery |
| Grok, Pi, Antigravity (local or isolated) | A terminal tab in the environment running the fixed login command (`agentTerminalSignInCommand`). For a local session on another machine, that machine's Settings sign-in (`MachineAuthRecovery`) | Use Retry after signing in |

Every card keeps the Retry button. Pipeline controls share a pending state, and
a failed retry keeps its error and the retry action in the card. When an in-card
login expires, the card clears its link and code and offers a fresh sign-in.
Moving to another step leaves the sign-in on its machine and ends the previous
card's automatic follow-up.

The card's own Retry starts the step in a new session. The backend also
continues the step by itself, as described next, and whichever comes first
wins: a Retry that arrives within five minutes after the build went on answers
with the build as it is.

### Steps that go on by themselves

A build names why its provider stopped a step, in its error, its notice to a
coordinator and `get_build_pipeline`: the account is signed out, its limit is
reached, the provider is overloaded, the network failed, and so on, with the
provider's name (`provider-stop.ts`). The cause is the bridge's structured reason,
else the error text. When neither names one, the error keeps the provider's own
message, scrubbed of credentials and cut to 400 characters.

Two kinds of stop pass, and the build does not wait for a person then
(`build-pipeline/provider-recovery.ts`):

- **Signed out.** The build fails and says so, then looks every 15 seconds
  whether its machine has another login for the step: one that is signed in and
  is not the one the step was refused on. An automatic move brings one, and so
  does signing in, also to the same account. A login is its account and when that
  account was last signed in or renewed, stored as a digest; renewing another
  account changes nothing. A login without a date, such as a Codex API key, is
  told apart by a digest of itself. When the login could not be read as the step
  stopped, the first signed-in one that can be read is tried. The build goes on
  when no other work holds the environment's bridge on the old login and no graph
  run holds the checkout. At most three times per step
  (`MAX_ACCOUNT_CONTINUATIONS`), then it stays stopped and says how often it was
  refused.
- **Overloaded, rate limited or no network.** The step stays active and is tried
  again after 30 seconds, 2, 5 and 10 minutes, or later when the provider asks
  for it. A wait over 15 minutes, or a fifth failure, fails the build.

Billing, a refused request, an unavailable model and an unknown error are never
tried again. A used-up limit has its own path
([Resending what the limit stopped](#resending-what-the-limit-stopped)).

The step goes on in its own session with one continuation message. Before it is
sent, the session is read again: a turn that runs is left alone, and a result
that was already submitted is taken, also when the session itself is gone. A
prompt whose arrival is unsettled is settled first. A prompt the provider refused
because nobody was signed in was never sent, so it goes out itself instead of the
continuation. Without a result, a session that is gone starts the step again.

A review keeps its finished reports and runs again only what the stop ended:

- A stopped consolidation runs again alone, on its own cause. A reviewer that
  failed before it does not start again.
- Without any report, the reviewers that met a passing error run again together,
  after the longest wait one of their providers asked for. Without such an error,
  the signed-out reviewers of the provider that has an account again do.
- A reviewer with another failure (billing, a refused request, another provider's
  sign-in) waits for Retry, as does a review the user stopped a reviewer of. When
  the review package cannot be verified any more and such a reviewer exists, the
  build stops and asks for Retry, because a new panel would start all of them.

While a build waits for an account it has not ended: its ticket keeps its column
and its issue gets no comment. Both hear once how it ended. A ticket that a later
build took over keeps that build's column.

All of it is in the build's record (`providerRecovery`), so a restart neither
loses nor repeats it. Retry, restart and pause drop it, and a cancel ends it.
The build stops waiting for an account after seven days, or once a later build
took its ticket or environment. It does not go on while its environment is
stopped.

For a provider without managed accounts here, and for a container signed in on
its own, the step's bridge is asked whether it is signed in. A bridge that said
it was signed in while the provider refused it shows no change, so such a step
may need Retry. Not covered: a Multi Review outside a build, graph runs and
plain tabs name the cause where they share the code, and do not go on by
themselves. No real provider was signed out or overloaded to test this; the tests
use fakes.

### Shared container recovery

Chat, pipeline steps and Agent Info consult the environment on the owning node.
For containers sharing a login, Codex renews the active machine account,
Cursor uses its machine SDK login, and Grok and Pi use Settings’ machine
login operations. OpenCode keeps the refused provider’s action when known
and routes to provider settings otherwise. Claude retains its existing
account card and automatic resend rules. A revoked provider uses the
container flow. No shared credential is imported from a container.

A refusal during a turn places recovery in the transcript. A readiness lock
before the first turn keeps it above the composer. A successful machine login
does not prove that replaying a prompt is safe. For Codex the user resends
the message. A pipeline retry initiated by the Codex card checks for a
signed-in bridge with no pending login first. It asks every few seconds
(`FOLLOW_UP_VERIFY_POLL_MS`) for up to three minutes
(`FOLLOW_UP_VERIFY_TIMEOUT_MS`), because the container receives the login on
the next watcher pass, and retries at most once per sign-in. Pressing Retry
after the sign-in replaces the automatic retry. When the container never
confirms, the card says so and leaves the retry to the button; a new sign-in
promises the automatic retry again. The Grok and Pi cards report that the
machine login changed only for a sign-in that succeeded while the card was
shown, never for a failed attempt or a success the machine held before.

Claude counts as isolated in every container while the owning machine's
`useHostClaudeCredentials` is off (`useContainerLoginScope`), so Agent Info
shows the container's terminal sign-in rather than the machine's.

A Cursor bridge start in a container that does not share Cursor removes the
API key and SDK credential an earlier start delivered
(`deliverContainerCursorCredentials`), rather than only skipping the write.

## Sign-in readiness

Every platform reports a missing login before a send as
`readiness: { state: "authentication-required", message, signIn }` on its
session status (`NativeAgentReadiness`). The tab locks the send button and
uses machine recovery for shared containers. Otherwise it shows the message with the route `signIn` names: an in-tab sign-in for
`browser-url` and `device-code` (Codex, Cursor), and otherwise the hint plus a
terminal tab running the platform's login command (`agent-sign-in.ts`; the
commands are fixed in the renderer, never taken from a bridge). A session on
another machine whose terminal would open the page there uses machine recovery
too ([above](#signing-in-from-a-client-on-another-machine)). Claude shows
`ClaudeAuthRecoveryCard` instead. A bridge or backend that predates `signIn`
leaves it out, and the tab then reads the platform's auth status for the route.

Readiness is reported only when the login is confirmed missing, because it
locks the composer: a missing value means unknown and never locks. Each
platform re-reads its evidence cheaply, so a login made in a terminal unlocks
the tab without a send.

| Platform | Locked when | Cleared by |
| --- | --- | --- |
| Codex | `account/read` confirms a sign-out | the next account read; a visible locked tab asks every 10 s, so a `codex login` made elsewhere unlocks it |
| Cursor | no stored or environment credential | each status read |
| Claude | an `accountInfo()` probe finds no credential | a probe that finds one, at most every 30 s while locked; a replaced bridge |
| Pi | the model catalogue read succeeds with no models | the next catalogue read, at most every 30 s |
| Grok | no `$GROK_HOME/auth.json`, `XAI_API_KEY` or auth-provider command | each status read (a file check) |

Settings' own Grok badge is stricter than the lock: an `auth.json` with no
login entry (empty, malformed or `{}`) reads as signed out, so the card keeps
its sign-in button, while **Sign out** still removes the file.
| OpenCode | OpenCode reports no allowed provider connected | the picker's catalogue read, cached 30 s |

- Claude's probe spawns a CLI, so it runs only on an auth read or when Claude
  answers a turn with `error: "authentication_failed"`. `accountInfo()`
  reports a signed-out directory as `tokenSource: "none"` with
  `apiProvider: "firstParty"`, and it cannot see an expired token, so an
  expired login stays a turn error with the transcript card. After such a
  turn, an auth read that still finds a credential reports `expired` instead
  of `signed-in` until a model answers again (`claude-sign-in.ts`). That
  never locks the composer.
- Cursor's status read never waits on Cursor's API for long. Readiness comes
  from the stored or environment credential; `Cursor.me` only supplies the
  account label, and the bridge waits at most `ACCOUNT_LOOKUP_TIMEOUT_MS`
  (3 s) for it (`bridges/cursor-bridge/src/credentials.ts`). A lookup that
  misses the bound leaves the session signed in and ready, labelled with the
  stored email or "Cursor account". That fallback is not cached, so the label
  can recover on a later read. Reads share a lookup for up to 15 s. After
  its first timeout, reads return the fallback immediately until that window
  expires or the lookup settles. A later read can then start a fresh lookup.
  `Cursor.me` takes no abort signal, so abandoned requests may overlap; the
  retry window limits new requests to one per 15 s for the same credential. The backend gives the status request
  30 s.
- Grok's ACP `authenticate` does not fail without a login: it waits on an
  interactive sign-in. The bridge refuses before asking, and a session created
  without a login is deferred (no agent, empty `acpSessionId`) until the first
  attach or prompt after one exists.
- OpenCode's own `opencode` provider is connected with no login, so the default
  allowlist never locks. A local tab sends the user to Settings → OpenCode
  rather than a terminal (see [OpenCode provider sign-in](#opencode-provider-sign-in)).
  OpenCode cannot tell an expired key from a valid one, so that stays a turn
  error, which offers the provider's sign-in inside its row.
- Background work never sees the banner. A bridge refusing a prompt for a
  missing login answers 401 with `kind: "authentication-required"`, and the
  backend passes that message through unwrapped on every platform.

### Sign-in end

`NativeAgentAuthStatus.account.expiresAt` is when a login ends for good (a
refresh chain's end or a key's expiry, never an access token the provider
renews itself), and `expiresAtEstimated: true` says the provider only
estimates it. Agent Info's account card and Settings' sign-in card show it on
one line under the account label (`SignInExpiry`): "Sign-in ends 3 Dec 2026",
"about" for an estimate, an amber reminder within three days (six for an
estimate) and an emphasised "Sign-in may have ended" once the date has
passed. No date, no line. The backend keeps the field only when it parses as
a date (`normalizeAccountExpiry`).

| Platform | Source |
| --- | --- |
| Cursor | the stored API key's `apiKeyExpiresAtMs`, on the tab and in Settings |
| Claude | `credential_expires_at` on each numbered SDK result, tab only: the refresh chain's end as stored at sign-in, the server's date or a 30-day estimate, so always marked estimated. The bridge keeps it in memory for the account key of the CLI that wrote the result (its initialize answer) and serves it only beside that account; a numbered result without one drops it. Settings reads the host login, which has no date |
| Codex, Grok, OpenCode, Pi | none: their accounts report no login end. Pi's and Grok's OAuth `expires` is an access token they refresh |

### Turn-time auth notice

A login that stops working during a turn is shown as the tab's `auth` notice
(`NativeAgentNotice { kind: "auth", state, message, occurrenceId }`), a warning
beside the transcript's sign-in card, rather than as a failed spawn. Claude and
Codex put an `authNotice` on their session read (`GET /session/:id`,
`/session/:id/status`), and the backend reads it field by field
(`normalizeProviderAuthNotice`) into the first snapshot notice.

| Platform | Raised by | Cleared by |
| --- | --- | --- |
| Claude | `auth_status` with an `error` (`expired`) or `isAuthenticating` (`needs-auth`); a turn refused with `authentication_failed` (`expired`) | `auth_status` reporting the authentication finished; any real model answer |
| Codex | `modelProvider/authRecoveryStarted` (`expired`); a turn failed with `unauthorized` or a forwarded 401 (`needs-auth`, worded for the refused login) | `authRecoveryCompleted`, unless its text says the renewal failed, which keeps a `needs-auth` notice; a completed turn; a successful sign-in (`account/login/completed`); a different login stored in `CODEX_HOME` (stored-login reload, `account.signedIn`) |

Codex's completion carries no outcome field (codex 0.162 says succeeded,
failed-permanent or failed-transient only in its message), so the failure check
reads its text; a real sign-out still locks the composer through readiness. The
notice is in memory on the bridge: a restarted bridge starts without one.

A login the API refuses outright sends no recovery at all. Codex 0.162 and
0.164 treat an invalid API key as signed in (`account/read` reports it), retry
the request and fail the turn with `codexErrorInfo: { httpConnectionFailed:
{ httpStatusCode: 401 } }`. `toTurnError` keeps that status (`httpStatusCode`),
and a turn failed with `unauthorized`, or with a 401 on any variant that
forwards one (`httpConnectionFailed`, `responseStreamConnectionFailed`,
`responseStreamDisconnected`, `responseTooManyFailedAttempts`), raises the
`needs-auth` notice (`refusedLoginNotice`, `sessions/auth-recovery-notice.ts`).
Only a 401: a failure with no status or a 5xx never locks the composer. A
second refusal keeps the occurrence, so a dismissed notice stays dismissed.

The notice names the login `account/read` reports (`account.type`); the
turn's error does not say. The engine keeps the kind from every signed-in
answer (`getAccountLoginKind`) and emits `account.loginKind` when it changes,
because the refusal's own read usually answers after the turn has failed. The
runtime then rewords the notice in place, keeping its occurrence
(`withRefusedLoginKind`):

| Login | Notice |
| --- | --- |
| API key | "Codex's API key was refused. Replace it with codex login --with-api-key, or sign in to Codex with ChatGPT instead." |
| ChatGPT | "Codex's ChatGPT login was refused. Sign in to Codex again to keep working." |
| Not known yet | "Codex's login was refused. Sign in to Codex again to keep working." |

The banner's **Sign in to Codex** is the ChatGPT sign-in, which replaces an
API key with a ChatGPT login. Orkestrator's Settings have no Codex key field.
A key stored in `CODEX_HOME` (what `codex login --with-api-key` writes) clears
the notice without a sign-in: after a refusal the engine fingerprints the
stored login, and the next `account/read` that finds a different one replaces
the app-server child and emits `account.signedIn` (checked live on 2026-10-29).

A ChatGPT login refused mid-turn is different: Codex 0.164.0 can recover it.
Its binary has the refresh reason `unauthorized_recovery` and recovery
outcomes `recovery_succeeded`, `recovery_failed_permanent` and
`recovery_failed_transient`. An API key has no recovery steps ("No more
recovery steps available."). So a ChatGPT 401 sends `authRecoveryStarted` and
`…Completed`, and a refused refresh ends the turn with `RefreshTokenFailed`
("Your access token could not be refreshed … Please log out and sign in
again."). The renewal-failed check and the 401 rule both cover that. Which
`codexErrorInfo` that turn carries (probably `unauthorized`) has not been seen
live.

How each tab shows it:

- Claude: `ClaudeAuthRecoveryCard` appears inline at the end of the transcript,
  among the transcript cards, without locking the composer, and names the
  machine's active Claude account (the login a reauthentication renews). Claude
  Code ends a turn whose login is dead with an ordinary reply carrying
  `error: "authentication_failed"` ("Failed to authenticate. API Error: 401 …",
  "Login expired · Please run /login", "Failed to authenticate: this login
  reached its time limit and cannot be renewed. …"), not a terminal error row.
  The transcript does not keep that `error` field, so
  `isClaudeLoginRefusalText` (`@orkestrator/protocol/claude-login-notice`)
  matches those fixed replies in full; while one is the latest exchange the
  card stays, and the backend holds the refused prompt to resend. The bridge's
  notice is in-memory and can clear first, which used to take the card with
  it. The notice still asks for the card when the reply is not one of the
  known refusals. A terminal auth error row after the last prompt already
  carries the card in the transcript, so no second card appears then. Only a
  readiness lock with nothing in the transcript to answer is pinned above the
  composer. The CLI also blanks the stored credential once it fails to refresh
  it.
- Codex: the notice is treated like readiness: the banner offers the in-tab
  sign-in and the composer locks. Because no turn can complete while it is
  locked, a successful sign-in clears every thread's notice.

### Codex in-tab sign-in: browser or device code

Shared containers use the account flow above. The following applies to direct bridge logins.

Codex's browser sign-in finishes on a callback app-server serves on its own
loopback (`127.0.0.1:1455`), so it works only when the browser runs on the
same machine as the bridge. `begin_native_agent_sign_in` therefore asks for a
device code (`deviceCode: true`, sent to the bridge as
`POST /global/auth/login {"method":"device-code"}`, which starts
`account/login/start {"type":"chatgptDeviceCode"}`) when:

- the renderer is connected to a remote backend (`isRemoteGatewayConnection`),
  from both the tab banner and the agent information panel; or
- the environment is containerized, which the backend decides itself.

Otherwise it keeps the browser flow. The tab banner keeps the code visible
beside the page's address, and the panel's code toast stays until a read finds
the account signed in or no code pending. A sign-in with only an address is
never listed as pending, so its toast has its own id and stays until the
account reads as signed in, or the sign-in is cancelled or replaced. The panel
shows that toast from the start in a browser client, where a blocked popup
reports nothing, and for a backend on another machine. Bridges without a
device flow ignore the body.

An abandoned sign-in is cancelled on the provider's side too, for Codex and
Cursor. The Codex bridge keeps the `loginId` of the browser or device-code
login it started (never logged or returned), and
`POST /global/auth/login/cancel` sends `account/login/cancel`; the Cursor
bridge stops the login it is waiting on and keeps a stored one. Both answer
only `{ cancelled }`. The backend command is `cancel_native_agent_sign_in`; on
a bridge without the route it answers `cancelled: false`, and the client then
says that nothing was cancelled. The tab banner's **Cancel sign-in**, the
pipeline card's and the panel's toast call it, and a Codex device code that
lapses cancels its login on the bridge by itself.

## Settings sign-in card

Each enabled platform's settings page opens with a sign-in card
(`AgentSignInCard`) read without a session or a bridge
(`get_agent_sign_in_status`, `agent-sign-in-status.ts`), so it is there before
any environment runs the platform. It reads the same evidence the launchers
hand to bridges:

- Claude and Codex: the active account's login, as `listAgentAccounts` reports
  it. The card sits above the accounts list. Claude is signed in again from it
  (`ClaudeAccountSignInAction`); Codex uses the same account action with a device code.
- Cursor: the credential `cursorSdkAuthStatus` resolves. The card wraps
  `CursorSdkSignIn`, which keeps its own sign-in and sign-out.
- Grok: the bridge's checks before `authenticate` (a stored login,
  `XAI_API_KEY`, an auth-provider command). Settings starts `grok login --device-auth`.
  On macOS Grok asks the system to open the page itself, past any `open` on
  `PATH`, so it runs under `sandbox-exec` with only that request denied
  (`withoutSystemBrowserLaunch`); it then prints the address as usual. A Mac
  without `sandbox-exec` refuses the sign-in (`hostSignIn`) rather than run
  Grok bare.
- Antigravity: `login --status` on the selected machine, falling back to
  active local bridges when unknown. Settings uses `login --no-browser`.
- Pi and OpenCode: the provider entries in `~/.pi/agent/auth.json` and
  OpenCode's `auth.json` (ids and credential kinds only; a key-shaped id is
  dropped). An empty store reads `unknown`, never `signed-out`, because an
  environment variable or configuration may still hold a key. OpenCode's
  logins are managed under Provider sign-in below the card.

`HostProviderSignIn` observes one operation per machine and platform
(`start/get/submit/cancel_host_provider_login`). The backend owns the child
and timeout. Reopening Settings reads its current browser step, and a
pasted code or cancellation applies only to the matching operation ID.
Grok and Antigravity run their CLIs, Pi runs a private bridge child for a
single SDK provider. Only the public verification link and user code cross
back. API keys and pasted codes go to the child on stdin. Sign-out uses the
same machine’s CLI or SDK. Portable workers also offer sign-out for the
active Claude or Codex host login. Added accounts use Remove as usual.

## OpenCode provider sign-in

OpenCode has no accounts. It keeps one login per model provider (OpenCode Go,
OpenAI, …) in the host OpenCode database under Orkestrator's data directory
(`<data>/opencode2/`, `openCode2HostPaths`), which every local environment's
server shares and reads per use. Settings → OpenCode → Provider sign-in lists
the providers and signs each in, replaces its login or signs it out
(`OpenCodeProvidersSection`).

Each operation runs against a server on that database
(`withOpenCode2HostDatabaseServer`, `opencode2/host-database-server.ts`): a
running host server for the short requests, a private one for an OAuth
sign-in, whose attempt and callback listener live in the server that started
it. It calls OpenCode 2's integration and credential routes
(`opencode2/provider-login.ts`, `opencode2/credentials.ts`):

- **List:** `GET /api/integration` and `GET /api/provider`, read field by
  field. Provider rows carry their settings, API keys included, so only id, name
  and activation are passed on, and a key is only compared with OpenCode's
  shared free-access one. `storedLogin` means OpenCode reports a stored
  credential connection for the provider; a provider enabled only by the
  user's own configuration cannot be signed out here. OpenCode's own provider
  is enabled without any login for its free models (with the shared key
  `public`), which does not count as connected. OpenCode and OpenCode Go are
  listed first, signed in or not, and so is the default model's provider while
  it is not signed in; the rest are found by search. None of this changes
  which providers' models are offered (`openCodeModelProviders`).
- **Loading:** a server answers before its providers have loaded, with an empty
  or partial list, so `withOpenCode2HostDatabaseServer` hands it over only once
  they have (sign-out, which reads stored credentials only, does not wait).
  When that takes longer than 50 seconds, waiting for other OpenCode starts
  included, the pane says so and offers to try again. That is below the 60
  seconds a command to a connected machine may take.
- **API key:** `POST /api/integration/:id/connect/key`. The key goes straight
  through; nothing in Orkestrator stores, returns or logs it.
- **OAuth:** `POST /api/integration/:id/connect/oauth` returns the link and
  OpenCode's instruction text (a device code is lifted out of it for a copy
  button). `code` methods wait for the pasted code and send it to
  `…/connect/oauth/:attempt/complete`; every method then polls the attempt
  until it is complete, failed or expired, and a stopped sign-in deletes the
  attempt. The renderer polls `get_opencode_provider_login`, like the account
  sign-in. One sign-in runs at a time and is given 16 minutes. A browser
  method whose callback is a loopback (ChatGPT's browser sign-in) only
  completes when the browser is on the backend's machine; the headless method
  works from anywhere. On a client whose OpenCode is on another machine the form
  prefers a headless method and warns before a loopback one.
- **Sign out:** the provider's credentials are removed through
  `/api/credential`.

Because every host server reads credentials from the database per use, nothing
has to be restarted after a change. Containers are handed the host's logins
from OpenCode's `auth.json`
(`~/.local/share/opencode/auth.json`), which is now only that hand-off copy:
after each change the provider's entry there is brought in step with the
database (`exportOpenCode2Logins`), and while a host server runs, a login
OpenCode has refreshed replaces the file's older copy of the same login
(`exportOpenCode2Refreshes`). Running containers also receive changes through the login watcher and a mirror into the container server database. Restart only if the running server does not pick up the change.

Development profiles have their own databases and can share the user's
`auth.json`, so a refresh is exported only onto an entry provably of the same
login: where both name an account (and an enterprise host) those must match;
otherwise the entry's refresh token must be one this database has held. That
lineage is kept as one-way SHA-256 fingerprints in
`<data>/opencode2/refresh-lineage.json` (mode 0600, never the tokens), and a
sign-in export and each pass add to it. Another profile's login is left alone
whichever expires later.

A database that existed before OpenCode 1.x was retired (the preview's) is
reconciled with `auth.json` once, at its first use after the upgrade
(`opencode2/credential-upgrade.ts`): an environment's host server start, or
the server that Settings sign-in and the host model catalogue use
(`opencode2/host-database-server.ts`), so a user who only runs containers is
reconciled too. It takes the file's logins, as the old per-start reconcile
did, except an OAuth login it holds newer than the file's copy of the same
login, which it keeps; a login the file cannot hold (`external`) stays. A
marker, `<data>/opencode2/legacy-credentials-reconciled`, keeps it to once;
concurrent first users share one run, and a failed attempt is retried at the
next use.

Host work with no session (sign-in, the host model catalogue) may borrow a
running environment's host server, but always as the probe location
(`<data>/model-catalog-probe`), never the environment's worktree: 2.x resolves
configuration per location, so a project's own `opencode.json` providers and
restrictions must not reach the host catalogue. A coordinator's server is
never borrowed.

An OpenCode model request refused with HTTP 401 (or a 403 or OpenCode's own
auth error that says so) gets the failed provider's sign-in inside its error
row (`OpenCodeAuthRecoveryAction`). The inline error row carries the failed
message's `providerID/modelID` as `modelId` for this
(`openCodeCredentialFailureProvider`).

The CLI on the user's PATH is not used, and its own database is not read:
Orkestrator's servers run the managed `opencode2` binary on their own
database. Until 2026-11-11 sign-in ran on OpenCode 1.x's auth routes with
`auth.json` as the store; see "OpenCode 1.x retired (2026-11-11)" in
0008 (retired; `git show 17d28238c:docs/todo/agent-engines/0008-opencode-v2.md`).

## Credentials in auth answers

An auth answer never carries a credential. `GET /global/auth` and
`get_native_agent_auth_status` hold only the fields of `NativeAgentAuthStatus`.
`POST /global/auth/login` and `begin_native_agent_sign_in` hold only the URL to
open and the device code (Cursor's bridge also repeats the URL as
`loginUrl`). The URL and code go back to the client that asked and are never
logged, because the URL carries the OAuth `state` and the code completes a
device login.

- **Allowlist, twice.** Each bridge builds its answer field by field from what
  the provider reported, and the backend parses it the same way again
  (`HttpBridgeCatalog.authStatus` / `beginSignIn`), so a bridge that starts
  passing through a provider object cannot reach the renderer. OpenCode is
  read the same way in `OpenCode2SessionFeatures.authStatus`
  (`opencode2/features.ts`).
- **Logs.** Auth paths log fixed text or a redacted reason only. The Codex
  bridge redacts its route-failure line (`app.onError`) and its account-read
  warnings with `redactSecrets`. Hono's default handler would otherwise print
  the whole `AppServerRpcError`, including app-server's `data`.
  `open_in_browser` redacts the URL from a failed launch. Nothing logs command
  arguments or results. Every local bridge's stdout and stderr, which Debug
  logging writes to `<dataDir>/logs`, is reassembled into whole lines and
  scrubbed of credential shapes before it reaches the console
  (`forwardBridgeOutput`, `redactBridgeOutput`). A bare OAuth or device code
  has no recognisable shape, so the rule that bridges never print one stays
  the guard for those.
- **Recordings.** `scripts/scrub-codex-recording.ts` removes `authUrl`,
  `authorizationUrl`, `verificationUrl`, `userCode` and `loginId`. The opt-in
  notification recorder writes those verbatim.
- **Tests.** `tests/helpers/auth-secret-canaries.ts` plants credential-shaped
  canaries in each fake (environment, credential store, SDK answer), checks the
  answer's shape against the allowlist and captures console and stdio output.
  Every bridge's auth routes, the backend parser and OpenCode use it, and
  `tests/unit/auth-secret-guards.test.ts` fails if a bridge serving
  `/global/auth` has no such test.

## Plan usage

`get_plan_usage` reads the active account. `get_agent_account_usage` serves
the active account from the same shared reader, and reads any other account
from its own directory, cached for two minutes (ten seconds after an error).
Orkestrator never refreshes a token itself. Claude access tokens last hours,
so an inactive Claude account reports "refreshed while it is in use" once its
token lapses, until it is used again or automatic switching has Claude Code
renew it ([Stale and unknown readings](#stale-and-unknown-readings)). Codex
tokens last days.

Each account's last successful reading is kept in
`<agent-accounts>/last-usage.json` (`agent-accounts/last-usage.ts`). The active
account's reading is saved when it is read and when the user switches away from
it. Whenever a fresh read fails, including the lapsed-token case above, the last
reading is served instead with `stale: true`, its original `fetchedAt` and the
failure as `message`. Any window whose reset time has passed is shown empty.
Removing an account deletes its entry. A reading also says whether the account can
spend past its plan, when the provider says so (`paidOverage`; see
[Paid overage](#paid-overage)), and which limit resets it holds unused
(`resets`; see [Limit resets](#limit-resets)).

### Limit resets

Both providers give accounts resets that clear a limit on demand, and a reading
carries what an account still holds as `PlanUsageSnapshot.resets`
(`{ available, items: [{ count, label?, scope?, expiresAt? }] }`). Absent means
none held or not reported, never `available: 0`. Settings shows them under the
bars (`UsageResets` in `UsageReading.tsx`), so every card that shows usage shows
them. Display only: nothing here redeems a reset, and a reset is used in the
provider's own app.

- **Claude** reads `cedar_ember` from `/api/oauth/usage?cedar_ember=1`, the
  query Claude Code's own `/limit-reset` check sends; without it the payload
  has no resets. The read must also send Claude Code's User-Agent
  (`claude-cli/<pinned version> (external, cli)`, `CLAUDE_USAGE_USER_AGENT`):
  the endpoint judges eligibility by the calling surface and otherwise answers
  every account `eligible: false`, `ineligible_reason: "surface"`, with no
  grants. Each grant holds `resets_left` resets, says what it clears
  (`type`: `session`, `weekly`, `full`) and when it ends (`ends_at`). Paused,
  ended and empty grants and an account with `eligible: false` hold nothing. A
  400/404/422 on the query falls back to the plain endpoint so the windows
  still show. The payload is undocumented: the shape comes from the pinned
  Claude Code binary, so recheck `plan-usage/resets.ts` on a Claude Code bump.
- **Codex** reads `rate_limit_reset_credits.available_count` from the usage
  payload, which is authoritative (the credit list can be capped). When it is
  above zero, `GET /backend-api/wham/rate-limit-reset-credits` adds each
  credit's expiry and title; a failed detail read costs only those, never the
  count. The same fields are `rateLimitResetCredits` in the app-server's
  `account/rateLimits/read`.
- A grant whose expiry passes after the reading is dropped and the count
  reduced when the reading is shown (`activePlanUsageResets`), including a last
  known or shared reading. Resets travel in shared readings like the windows.

Each signed-in account's row in Settings has a refresh button that reads that
account alone with `force: true`, bypassing the two-minute cache; the section's
own refresh button forces every row.

A 429 from a usage endpoint is not retried until its `Retry-After` has passed
(clamped to 1–30 minutes; 5 minutes if absent), even by a forced refresh. The
endpoint's allowance is shared with the account's running Claude Code sessions.
Switching accounts clears the wait. Meanwhile the shared reader serves the
active account's last good reading as stale.

Session-reported usage windows are folded into the platform's card only when
the reporting bridge was launched on the active account
(`contextUsageWithPlanUsage` in `plan-usage/cache.ts`). The reporting account
is the one the bridge's launch resolved (`applyActiveAgentAccountEnvironment`,
kept as the connection's `accountId`); a container bridge reports `"unknown"`,
so its windows never fold. A bridge still finishing a turn on the previous
account therefore cannot put its windows on the new account's card: proved
live for Codex on 2026-10-26, and for Claude, whose bridge reports windows only
near a limit (`rate_limit_event` and the SDK usage report), by
`agent-accounts/accounts.test.ts` ("a Claude bridge still on the previous account
cannot fold its windows into the new account's usage").

### How old a reading is

Every card that shows plan usage (each account row on the Claude and Codex
pages, the plan usage card of every provider page, and Settings → Usage) shows
it through `UsageReadingBars` (`settings/UsageReading.tsx`), so the treatment is
the same everywhere:

- **When.** "Updated 9 Nov 2026, 14:03 (3m ago)": the reading's `fetchedAt` in
  the reader's own locale and time zone, with its age, which moves on every half
  minute while the page is open. A [shared reading](#shared-readings) adds the
  machine that took it ("… on Linux host A"); a reading this machine took names
  none.
- **Stale.** Past `PLAN_USAGE_DISPLAY_STALE_MS` (30 minutes), or served as the
  last known reading after a failed read (`stale: true`), or with an unreadable
  time, the bars are muted and the line carries a **Stale** label
  (`isPlanUsageReadingStale`). The last known reading's failure message is shown
  under it. The card's refresh button reads again. This bound is for people
  only: automatic switching keeps its own five minutes
  ([Stale and unknown readings](#stale-and-unknown-readings)), because it acts on
  a reading while a person only reads it. Thirty minutes is a fraction of the
  5-hour window, so a figure that old never passes for current, and long enough
  that a reading the periodic checks or another machine took is not flagged
  between refreshes.
- **Never read.** A row with no reading at all (a failed read and no last known
  one) says "Usage has not been read yet." under the failure.

An account row reads again, from the two-minute cache, when its machine
announces a newer reading (`agent-usage-readings-changed`,
`useAgentUsageReadingsChanged`), so a reading another machine shared shows
without a refresh.

### Shared readings

Each machine reads usage only for its own logins, and the same login is often
signed in on several machines under different local account ids (`default` is
the host login). On 2026-11-08 Linux host C (x64, 12 cores) moved to a login on
its own 2.5-day-old 31% reading while another machine had just read it at 100%.
So the newest reading of each login, from any machine, is kept by the command
node and handed to every machine with the same login.

- **Identity.** A login is its provider, its email (trimmed, lower case) and,
  where the provider reports one, its organisation or workspace id: Claude's
  `organizationUuid`, Codex's ChatGPT `account_id` (`UsageIdentity`,
  `usageIdentityKey`). All three must agree, so the same email in two
  organisations is two logins. A login without an email is never shared.
- **What travels.** Usage only: the windows (percentages, token counts, spend,
  credits, reset times, lengths), the plan name, whether paid overage is on,
  the limit resets held (count, kind, expiry), `fetchedAt`, and the machine that took it (`nodeId`, `nodeName`). Every
  reading is rebuilt field by field on the way in and out
  (`parseSharedUsageReading`), so a message, a token or a cookie never leaves a
  machine, whatever a snapshot or a peer carries.
- **On each machine.** Every fresh reading `readAgentAccountUsage` takes of a
  matchable login (the Settings rows, active plan cards including Usage limits,
  the switcher's reads, a forced refresh) is
  kept as that login's newest in `<agent-accounts>/shared-usage.json` (at most
  256, oldest dropped) and announced as `agent-usage-readings-changed`
  `{ platform, origin: "local", emails }`. Every account's usage answer is then the newer
  by `fetchedAt` of this machine's own answer (fresh, last known or failed) and
  the login's shared reading (`newestPlanUsage`); a failed read with no reading
  at all loses to any shared one. A shared reading is not marked `stale`: its age
  decides, here as in Settings. A window whose reset has passed since is shown
  started over, as for a last known reading.
- **Live Settings refresh.** Account rows and plan cards subscribe to the selected
  machine through the shared event layer, including relayed leaf events and gap
  recovery. Email-bearing events refresh matching rows only; a reconnect rereads
  all visible rows. Event reads use `cacheOnly`: retained local/shared state,
  even after the provider cache expires, with no provider requests. Mount and
  manual refresh retain normal cache/rate-limit behavior. The identity is captured
  with the account generation and shared publication stays under the mutation
  fence, so reauthentication cannot relabel an older reading.
- **The command node** (`NodeUsageSync`) collects every connected node's logins
  and newest readings (`collect_shared_usage_readings`), keeps the newest per
  identity in its own store, which holds every identity, not only its own, and
  sends each node the newest reading of each login it has, where that is newer
  than what the node reported (`apply_shared_usage_readings`). A node speaks only
  for logins it reported: a reading of any other is ignored. A pass runs when a
  node connects or its stream resyncs (so a node that reconnects catches up from
  the central copy, even while the machine that took the reading is offline),
  when a node announces a reading of its own (`origin: "local"`; `"shared"`
  only tells its Settings to read again, so a pass never feeds itself), when the
  command node takes one, and once a minute. Passes are debounced by a second
  and never overlap. Both leaf commands are `internal` and refused unless the
  caller is an attached command node; `node-routing.ts` never routes them.
- **Clocks.** A reading dated up to two minutes ahead of the receiver
  (`SHARED_USAGE_CLOCK_SKEW_MS`) is dated now; one further ahead is refused,
  because a clock far ahead would otherwise make one old reading outrank every
  real one for as long as it stays ahead.
- **Failures.** A node whose collect fails, an `unknown-command` answer
  included, is reported as failed for that pass and neither sends nor receives
  readings in it; it keeps showing its own. (The separate "takes no part"
  answer for nodes that predate the commands was retired with legacy support
  on 2026-11-14, to-do 8108.)

## Containers

A container receives the active account's login instead of the host's at
these points (`agent-accounts/containers.ts`). Nothing is rewritten for a
platform that never had an account added, renewed or made active, and a
provider the environment has revoked is never handed a login.

- **Creation.** `activeAgentAccountInputRoots` makes staging read the login
  files (`auth.json`, `.credentials.json`, `.claude.json`) from the account
  directory and everything else from the host directory. It is still one
  stage and one mount.
- **Every start.** Before `docker start`, `refreshStagedAgentAccountLogins`
  rewrites the login files in the container's current staged revision, so the
  entrypoint imports the active account. The staged `.claude.json` is a
  single-file bind mount and is rewritten in place to keep its inode, through
  the same allowlist staging uses (`claudeContainerConfig`). After
  start, `syncContainerAgentAccountsOnStart` pipes Claude's credential in for
  the active account and writes the marker.
- **Upgrading the Claude config filter (M8).** Containers already running
  during the upgrade need an explicit stop and start through the environment
  controls. Opening a running container or restarting the backend does not run
  the staged-file migration. Stop/start sanitizes the staged file and rebuilds
  both the relay and imported copies; until then the old raw content remains
  readable. Images without staged inputs remain outside this fix (M9).
- **Bridge start.** Each container records the login it holds in
  `/tmp/orkestrator-<platform>-account` as `<accountId>[:<loginGeneration>]`;
  a missing marker means the host login. When it differs from the active
  account and the in-container bridge is idle,
  `reconcileContainerAgentAccount` writes the new login into the container,
  updates the staged revision, stops the bridge and only then writes the
  marker. A busy bridge keeps its account until idle.
- **Older images.** A container created before staged inputs mounts the host
  homes read-only and its entrypoint copies them into `/home/node`, so a
  restart would bring the host login back. On every start of such a container
  (no inputs-revision label) the active Claude identity is pushed in, and the
  active Codex login too while its marker proves an unreconciled boot and
  Codex has no live work (`applyActiveCodexLoginAfterLegacyBoot`). Only the
  container's own copy is written; the marker is left for the next bridge
  start. Retiring the legacy mount removes this step.
- **Terminal open.** `start_terminal_session` first runs
  `applyActiveAgentAccountsForContainerTerminal`, so `claude` and `codex` in a
  new container terminal use the active account. It writes the login and the
  staged copy but neither stops the bridge nor writes the marker, waits behind
  the platform's bridge operations, is skipped while that platform has live
  work and gives up after 10 s.

`useHostClaudeCredentials: false` keeps every Orkestrator-held Claude token
out of containers, whichever account it belongs to, and the terminal hand-off
then leaves Claude alone, because the container's own login was signed in
from a terminal inside it.

## Coordinator conversations

A coordinator's private Claude directory (`prepareCoordinatorClaudeHome`)
never holds a login. `applyCoordinatorClaudeAccount` removes any login an
earlier build copied in, and on macOS removes once per process any Keychain
entry Claude saved under that directory. It then reads the active account's
login (Keychain first, then file; for the host login exactly as Claude does)
and passes only the access token, as `CLAUDE_CODE_OAUTH_TOKEN`. A refresh token
is never handed over: a copy rotates away from the account's own login, and on
macOS `~/.claude/.credentials.json` is often stale beside the Keychain login,
so a copy of it fails with "OAuth session expired and could not be refreshed".

A login whose access token has lapsed is refreshed first, through the
keeper's `refreshLocalLoginIfDue` (the same `claude -p` refresh containers
use). While any coordinator runs on a handed-over token or waits for one,
`ContainerClaudeLoginKeeper` keeps the active login refreshed even with no
container running and with the container opt-out on.

A Codex coordinator gets the same treatment through a file, because Codex
has no access-token variable: `prepareCoordinatorCodexHome` writes the active
login's `auth.json` into the coordinator's private `CODEX_HOME` access-only
(`coordinatorCodexLogin`, the `restrictCodexAuthSnapshot` form containers
receive). The refresh token is blanked and `last_refresh` set to now, so Codex
uses its access token until it actually expires instead of refreshing early.
Codex rotates the refresh token on every refresh, so a coordinator refreshing
a whole copy would retire the account's own login. An API-key login is copied
as is. Before startup, or reuse of a bridge whose token is near expiry, the
backend renews a due login in its owning home with Codex app-server's
`account/read { refreshToken: true }`. Requests are serialized per owning home,
re-read the saved login before refreshing, and back off after failed renewal.
The owner retains the rotated refresh token; only the renewed access token is
handed over. Agent-test profiles never renew a borrowed host login.
App-server's `chatgptAuthTokens` login would avoid the file but needs the
`experimentalApi` capability, which the coordinator bridge leaves off.

Either token cannot be renewed by the coordinator, so its expiry is recorded
(`LocalServerRuntime.launchedTokenExpiry`). Within five minutes of expiry an idle
coordinator bridge is replaced if a fresher login is available, and otherwise
once the token has expired. Coordinator bridges also move to a newly active
account once idle, like other bridges.

When there is no live token to hand over (signed out, or an access token that
lapsed while nothing used the account), the bridge launches without one and
answers "Not logged in". It is recorded as loginless (`LocalServerRuntime.isLoginless`), and every
later use checks the account again, so an idle bridge is replaced as soon as a
token exists. This covers sign-ins Orkestrator is never told about, such as
`claude auth login` in a terminal. A Codex coordinator with an inherited
`CODEX_API_KEY` or `OPENAI_API_KEY` is not recorded as loginless.

## Coordinator switching

A main coordinator can list and switch accounts (Control MCP capability
`accounts`; `control-mcp/account-tools.ts`), so "switch to an account with
usage left when the workers hit their limit" needs no one at the keyboard
when the user said so in advance.

- `list_provider_accounts` calls `list_agent_accounts` and, per signed-in
  account, `get_agent_account_usage` on this machine, or on another through
  `invoke_on_node` (`nodeId`; a node needs no copy of the project, because
  accounts belong to the machine). Each account reports its quota windows
  with `remainingPercent`, `exhausted` and `hasAllocationLeft` (`true`,
  `false`, or `"unknown"` when no current reading exists, which is common for
  an idle Claude account whose access token lapsed).
- `switch_provider_account` calls `set_active_agent_account`, the command the
  Settings switch calls, so a coordinator switch is exactly a user switch:
  machine-wide for that provider, idle sessions move on their next turn, a
  running turn finishes on the old account, nothing restarts, and
  `agent-accounts-changed` updates every open view. It never writes a
  credential. The result says so (`scope: "machine"`, `effect`).
- **Approval.** A switch changes which subscription pays, so by default it is
  a `switch-agent-account` request (`nodes/node-action-requests.ts`) the user
  approves in the coordinator-request dialog; its executor
  (`nodes/node-account-switch.ts`) runs the same command, and the outcome is
  mailed back to the coordinator. The one exception is a self-timer that
  carries the user's permission ([scheduled-jobs.md](scheduled-jobs.md#self-timers)):
  set with `authorizeAccountSwitch` in a turn the user started, naming the
  providers and any other machines, and used within two hours of firing.
  Such a switch runs through `run_timer_agent_account_switch`, which records
  it like the standing permission's (`authorizedBy: "self-timer"`, with the
  timer's id and the user's words, outside that permission's hourly limit),
  toasts it and lists it under the provider's accounts in Settings. Settings →
  Automations badges each timer that carries the permission, with the user's
  words, and says when it lapses.
  The other is the [standing permission](#switching-without-asking) in Settings.
- `get_usage_limits` (`agent-usage-limits.ts`, command
  `get_project_usage_limits`) finds the tabs that need it, from each session's
  last recorded turn outcome. The outcome's `failureKind: "usage-limit"` is
  the provider's own word when the bridge reported it (see
  [Usage-limit signal](#usage-limit-signal)); without it the error text is
  classified (`classifyUsageLimitError`: Claude's "hit your limit", Codex's
  `usageLimitExceeded`, Grok's `USAGE_EXHAUSTED`, OpenCode's "limit reached"
  retry). Each listed tab says which (`signal: "provider" | "text"`). It adds
  the plan-usage cache's windows at 100 % that have not reset. A tab stays
  listed until a later turn completes.
- **Resuming.** Nothing restarts a tab a limit stopped after a coordinator's
  switch; the coordinator does, guided by the results. A switch that ran
  returns `limitedTabs` (this project's tabs on that machine whose last turn
  stopped on that provider's limit) and a `resumeStep` telling it to send each
  one short prompt with `send_prompt_to_tab`; the mail for an approved switch
  says to read them with `get_usage_limits`. A switch tool that also spent
  turns would be harder to approve, so it does not.
- `set_account_auto_switch` changes the ticks of
  [automatic switching](#automatic-switching), which resends what a 5-hour or weekly
  limit stopped by itself and tells the coordinator each time.

Grok, Pi, OpenCode and Cursor have no accounts to switch; the tools say so.

### Switching without asking

An approval only helps while someone is there to give it. On 2026-11-04 two
requests waited about four and a half hours overnight while seven build
pipelines failed on the 5-hour limit they were meant to avoid. So each
provider's accounts in Settings have a second tick, **Let Coordinators switch
accounts without asking**, off by default
(`@orkestrator/protocol/coordinator-account-switch-grant`).

- **Where it is held.** In the global config of the machine where the approval
  would otherwise be asked, the coordinator's own (`coordinatorAccountSwitchGrant`,
  per provider). It covers the switches that machine's coordinators make on
  itself and, with `nodeId`, on the machines it controls. It is not inherited: a
  command node's choice says nothing about a leaf's own coordinators, and Settings
  shows and changes the tick of the machine picked in its header. Only
  `set_coordinator_account_switch_grant` writes it; `update_global_config` keeps
  the stored value, so neither a stale settings form nor anything a coordinator
  can reach grants it.
- **What it does.** `switch_provider_account` reads it on every call, so turning
  it off takes effect for the next one. When on, the tool calls
  `run_granted_agent_account_switch` on its own backend (never routed to another
  node), which checks it again, records the switch in the request store as a
  `switch-agent-account` request with `authorizedBy: "standing-grant"`, already
  approved, and runs it with the same executor an approved request uses
  (`nodes/node-account-switch.ts`). The tool returns `state: "switched"`; no
  request waits and no mail repeats the outcome. A leaf receives only the same
  `set_active_agent_account` as before, so an older leaf works unchanged.
- **Guardrails.** Only to a signed-in account of that provider, and never to one
  whose usage reading has a window used up that has not reset (an account with
  no reading is not refused: an idle Claude account often has none). At most
  three such switches per target machine and provider in a rolling hour, failed
  ones not counted; the store's records are the count, so it survives a restart.
  Past that the call files an ordinary approval request whose `askedBecause`
  says so, and the dialog shows it. A rescue needs one switch per machine and a
  second covers a wrong first choice; the third is the most a coordinator
  flipping accounts in a loop gets before someone has to look.
- **What the user sees.** Each switch shows a toast naming the machine, both
  accounts, the coordinator and its reason (`coordinator-account-switched`), and
  stays in the switch log (`get_coordinator_account_switch_grant`, the newest
  ten) as long as the request store keeps it. The switches self-timers made are
  logged and toasted the same way, marked as allowed by a timer. The log is not
  shown inline: a **View log** button with the number of entries sits under the
  tick and opens a dialog (`CoordinatorSwitchLog`) listing them newest first,
  each with its local date and time and age, the machine, from → to, and who
  asked and why. The list scrolls inside the dialog, Escape closes it and focus
  returns to the button.
- **Semantics.** Unchanged: machine-wide, a running turn finishes on the old
  account, and while automatic switching is on the switch pins the account and
  turns it off, as any manual switch does. That is deliberate. If it stayed on
  it would move the machine straight back to the account with the soonest weekly
  reset that has room, undoing the coordinator's choice.
- A self-timer's permission (`scheduleId`) still takes precedence over the
  standing permission, and keeps its own rules.

### Usage-limit signal

Two bridges report a usage limit as structured state, so a provider rewording
its refusal does not hide it. The Codex bridge keeps app-server's
`codexErrorInfo` code with a failed turn's error and, for `usageLimitExceeded`,
answers `errorCode: "usage-limit"` beside `error` on `/session/:id/status`. The
Claude bridge marks a turn whose `rate_limit_event` said `status: "rejected"`
and, if that turn fails, answers the same on `GET /session/:id`. Both clear it
with the error when the next turn starts. The backend reads it as
`ProviderSessionFailedError.failureKind` and records it as the turn outcome's
`failureKind`; without it the outcome is classified from its text and recorded
the same way. The coordinator's reader, the automatic switcher and the
workflows' resends all accept either (`usageLimitFailure`). A bridge that
predates the code still works through its text, counted as
`usage-limit.text-classified` for Claude and Codex
([version-compatibility.md](version-compatibility.md#register)).

## Automatic switching

Off by default. One main tick per provider, Claude and Codex, keeps the machine
on the signed-in account with room whose general weekly limit resets soonest. It
moves on when that limit or the account's 5-hour limit runs out, comes back when
the 5-hour limit resets, and resends the work either stopped. So each account is
used up in the order its week ends, and allowance is not lost to a reset. A tick
per account says whether that account takes part. Work that no account can continue
now can wait for the limit's own reset instead, with or without this tick; see
[Resuming at the reset](#resuming-at-the-reset). These are the only two providers
with accounts to switch between: Grok, Pi, OpenCode and Cursor hold one login per
machine. The backend
does all of it (`agent-accounts/auto-switch.ts`; the rule is pure, in
`@orkestrator/protocol/agent-account-auto-switch`), so it needs no client and no
coordinator. It never writes a credential: a switch only records which existing
login is active. `mise run verify:accounts:resend-live` runs the resend on real
bridges and the pinned CLIs against scripted provider servers
([below](#proving-the-resend-without-a-billed-turn)). The live checks still owed
(real accounts at their limits, two machines) were in to-do 1250 (retired
2026-11-10) and are now in the manual-test checklist, to-do 7568.

### Which limits count

Two, doing different jobs. The **general weekly limit** (`generalWeeklyWindow`) sets
the order and says who has room. The **5-hour limit** (`fiveHourWindow`) only says who
has room, and never changes the order. A model or apps limit counts for neither.

- **Claude:** `seven_day` is the week and `five_hour` the 5-hour limit.
  `seven_day_<model>` and `seven_day_oauth_apps` never count.
- **Codex, the 5-hour limit:** whichever of `primary` and `secondary` is shorter than
  a week, 300 minutes on the accounts seen so far. It goes by length rather than by
  exactly 300, so a plan with another short window still works.
- **Codex, the week:** whichever of `primary` and `secondary` is 10,080 minutes long. The
  slot itself says nothing, because the usage endpoint can report the week in
  either. Evidence, against the pinned 0.166.0: the app-server protocol's
  `rateLimitsByLimitId` is "keyed by metered `limit_id` (for example, `codex`)"
  (`GetAccountRateLimitsResponse.ts`), and the binary's usage payload has
  `RateLimitStatusDetails` for `rate_limit` beside `AdditionalRateLimitDetails`
  (`limit_name`, `metered_feature`, `rate_limit`) for everything else. The reader
  takes `rate_limits_by_limit_id.codex` or `rate_limit` and never
  `additional_rate_limits`, so those two slots are only ever the general limit.
  A session's `account/rateLimits/updated` names its bucket too, and the bridge
  now ignores any `limitId` other than `codex`
  (`app-server/event-reducer.ts`), which would otherwise have folded a metered
  feature's week into the account's. No real account has confirmed this live.

A limit error's text cannot say which limit it was
(`classifyUsageLimitError`), so a Fable, other model-specific or apps limit is told
apart from these two by reading usage, never by its words. Claude's refusal arrives as a
result with `is_error` and its words only in `result`; the bridge now carries
those words as the turn's error when they name a usage limit, where it used to
substitute a fixed sentence the classifier could not match
(`session-manager-prompt-handlers/result.ts`). Other API errors never take their
words from `result`, because it can hold the model's own text. They add what the
CLI's synthetic reply said, when that reply carried an error code
(`claudeApiErrorText`), scrubbed and cut. A container running an older bridge
still sends the fixed sentence, and so stays stopped.

### When it moves

Among the included, signed-in accounts with room on both limits, fresh usage ranks
before stale or unknown usage. Within each freshness class the soonest weekly
reset comes first; an unknown weekly reset ranks last (`rankAutoSwitchAccounts`). A tie stays on the active account. The order is strict
to the millisecond; two rules keep small differences from moving the machine:

- **The same login is one account.** Entries with the same email (ignoring case),
  such as the host login and an added account that signed in to it, share one
  allowance, so moving between them gains nothing. While the active entry is usable,
  its twins are not in the order, so no `soonest-reset`, `threshold` or `limit` move
  goes to one. A used-up entry's twins have no room either: when a fresh reading
  puts any entry at or past 98%, or a limit error is confirmed on one, the whole
  login is out. An idle twin of a stale reading past 98% with its reset ahead is out
  too, unless the idle twin's own reading is fresher: an older reading of one
  allowance never overrules a newer one. A stale reading of a twin never moves the
  active entry ([below](#stale-and-unknown-readings)). When the active entry is signed out or its
  tick is off, a twin that is signed in and included is a real way off it, so
  `signed-out` and `not-included` can move to one. An account's own tick goes by
  email (`isAutoSwitchAccountIncluded`), so twins share a tick today and the
  `not-included` case is one the rule allows rather than one the ticks can reach. An
  entry with no email is never anyone's twin.
- **A reset has to be worth a move.** A `soonest-reset` move needs another login to
  reset more than an hour sooner than the active account
  (`AUTO_SWITCH_RESET_TOLERANCE_MS`); exactly an hour stays. The tolerance lives in
  `decideAutoSwitch` rather than the sort, because it is not transitive. `threshold`,
  `five-hour`, `limit`, `signed-out` and `not-included` moves are not held back by it.
  A move back after a 5-hour limit resets is a `soonest-reset` move, so it is held
  back too: an account whose week ends within the hour of the current one's is not
  worth a move, and the two run out about together anyway.

Before these rules, one machine moved between two entries for one login five times
in 70 minutes, because their reset times differed by 60 ms.

A week with three accounts, weeks ending first to third:

1. On the first. Its 5-hour limit reaches 98%, so the machine moves to the second
   (`five-hour`).
2. The second's 5-hour limit fills too, with the first's still out: on to the third.
3. The first's 5-hour limit resets: straight back to the first (`soonest-reset`),
   even with the second's still out.

Every account out on one limit or the other leaves the machine where it is until one
comes back.

Four things can move it:

- **Between turns.** A turn ending anywhere on the machine, at most once a minute,
  and a five-minute timer for work no turn-end edge reports, read each included
  account's usage (cached for two minutes, as for Settings) and move to the top of
  the order. That is a move when the active account's weekly or 5-hour limit reaches
  98% used, and also when another login with room (below 98% on both limits; see
  [One threshold](#one-threshold)) resets more than an hour sooner on every
  reading lately taken of either login ([Disputed resets](#disputed-resets)),
  or the active account's own tick is off. A running turn finishes on the old account, as with any switch. A native
  tab's next turn moves over. Workflow providers resolve the local bridge before
  creating a session or preparing each new turn, so an idle bridge moves over
  even when the provider is cached. A busy bridge stays on its running account: a shared registry of provider
  observations and sends keeps another workflow owner's running turn on it
  (`native-agent/workflow-account-handoff.test.ts`).
- **A 5-hour limit resetting.** Each check arms one timer per provider for the
  soonest reset of another included account only the 5-hour limit keeps out
  (`nextFiveHourRefresh`), 15 seconds after it, so the machine is back on the soonest
  weekly reset as it happens rather than at the next check. It costs one check. It is
  in memory, and the next check after a restart arms it again.
- **A limit error mid-turn.** The turn's error has to read as a usage limit, and
  then a forced read of the account the turn ran on has to show the general weekly
  limit at 100% or the 5-hour limit at 98% or more. The 5-hour limit counts from the
  threshold because it fills fast enough to read just under 100% at the refusal, and
  the machine would leave at 98% anyway. Anything less and the turn stays stopped,
  with nothing moved (`handleLimitStop`). Stops seen within two minutes share one confirmation. The
  session can already read the new account, when another stop's resend replaced a
  bridge they shared. Such a stop counts only if the turn was running before the
  last move, is not itself a resend, is seen within five minutes of the move, and a
  fresh reading of the account left confirms one of those limits. A turn sent after
  the move ran on the new account, so whatever stopped it, it stays stopped.
  Where to go is decided on fresh readings and a lower bar; see
  [After a refusal](#after-a-refusal).
- **A tick changing**, here or from the command node.

With every included account out, nothing moves and work stops at the limit. A Claude
or Codex tab then continues at the reset only when the user asked for it there or
turned the setting on ([Resuming at the reset](#resuming-at-the-reset)); nothing else
resumes by itself. The machine still moves to the account that resets, so the next
prompt runs. Grok, Pi, OpenCode and
Cursor have no accounts and are never involved. An isolated container
keeps its own login, so a stop inside one is not this machine's to act on.

### After a refusal

Once a limit has refused a turn, the machine has already lost work, so choosing
where to go differs from the between-turns check in two ways
(`handleLimitStop`, and `moveOffLimitedAccount` for a coordinator's own stop):

- **Every candidate is read afresh.** The between-turns check serves cached
  readings, and an idle Claude account's is usually hours old because its token has
  lapsed. Here each included, signed-in account is read forced, and for each login
  no entry could read freshly, Claude Code renews one entry's sign-in (trying the
  next twin if that fails) and it is read again (`readings(…, "probe")`). The
  renewal ignores the 30-minute backoff but runs at most once per account every
  two minutes (`URGENT_LOGIN_RENEWAL_SPACING_MS`), and a fresh reading taken by one
  stop serves the others for two minutes, since several turns stop together. Every
  fresh read is saved as that account's last known usage, so Settings shows the
  same numbers the decision used.
- **Under 100% is room.** The 98% threshold exists to move before a limit runs
  out; after a refusal, a little allowance beats none until the reset. A *fresh*
  reading below 100% on both limits is somewhere to go
  (`rankAutoSwitchAccounts(…, "after-refusal")`, `AFTER_REFUSAL_ROOM_PERCENT`). A
  stale reading at 98% or more with its reset ahead still keeps an account out,
  because only a fresh reading is trusted that close to the end. The next
  between-turns check uses the 98% rule again, so it moves on as soon as anything
  better has room.

On 2026-11-06 a coordinator stopped on its 5-hour limit and stayed stopped for 80
minutes. The other login's freshest reading said 98% weekly, and an idle twin of it
had last been read 15 hours earlier. Under these rules it would have moved.

When nothing has room, the machine records why (`lastKept` on the platform's
auto-switch state, cleared when the active account next changes): the account the
limit stopped, and for each other included, signed-in account the limit that kept
it out, the reading, and whether that reading was stale (`explainNoRoom`). Settings
shows it under the main tick until a later switch.

### Stale and unknown readings

Only a fresh reading can say the active account has run out or confirm a limit
error. The switcher treats a snapshot marked `stale: true`, fetched more than
five minutes ago (`AUTO_SWITCH_MAX_READING_AGE_MS`), or carrying an invalid or
future fetch time as stale. Five minutes matches the periodic evaluation
interval and is well within the shortest supported five-hour quota window:
usage can fill rapidly, so a future weekly reset does not establish headroom.
A limit error whose reading stays stale waits up to ten minutes, then stops.

The reading is the newest of the login from any machine
([Shared readings](#shared-readings)): one another machine took within those five
minutes counts as fresh here, so no renewal is needed, and a fresh one saying the
login is used up keeps the machine off it whatever this machine last read itself.

Each check renews an included, signed-in account (including the active one) if
its cached reading is stale or unknown, even when it has a future reset, and
forces a usage read after successful renewal. `probe` mode still reads every
candidate afresh and renews unread logins. If renewal or the fresh read fails,
every account with fresh usage ranks ahead of every stale or unknown account,
even when the older reading claims a sooner reset. Within each freshness class,
the soonest weekly reset ranks first, with an unknown reset last. A stale
reading at or above the existing threshold still conservatively keeps an idle
account out until its reset; it never proves that the active account ran out.
An unread account may be the last resort when no freshly read account has room.
Thresholds and included-account preferences are unchanged.

A target must be signed in when ranked, immediately before the switch, and
again inside the account mutation lock. A sign-out during asynchronous usage
reads therefore cannot commit a switch onto that account.

Renewal uses `renewAgentAccountLogin`, wired into the switcher as `renewLogin`:
`refreshHostClaudeLogin` runs in the account's own directory with a model no
catalogue knows. Claude Code renews under its own lock and fails before any
inference, spending no usage; Orkestrator never handles its refresh token. It
runs only for a renewable lapsed Claude login, never for Codex, never in an
agent-test profile, and never for the host login while `useHostClaudeCredentials`
is off. Regular checks share a thirty-minute renewal backoff, doubling after
failures up to six hours. Limit stops use the existing urgent two-minute
spacing. Removing an account refuses while its renewal runs, because the CLI
would recreate a directory deleted underneath it.

### One threshold

Between turns, the rule that moves the machine off an account and the rule that
chooses where to go use one threshold, 98% (`AUTO_SWITCH_THRESHOLD_PERCENT`), on
both the general weekly limit and the 5-hour limit. An account counts as having
room only below it; the 100% bar applies only after a refusal
([above](#after-a-refusal)).

A reading alone could not hold that line, because the reading of an idle account
can say less than the one that moved the machine off it: an earlier, lower last
known reading, or nothing at all. So the switcher remembers each login a fresh
reading put at or past 98% on either limit, and until that limit resets
(its reset time, or the window's length from the reading when none was given)
every idle entry of the login reads as held past 98% with that reset ahead
(`holdPastThreshold` in `agent-accounts/auto-switch.ts`). The `soonest-reset`
move ranks only accounts with room, so a held login is never where it goes,
however soon its week ends. The hold is lifted by exactly two things:

- **A later fresh reading below 98% of that same limit**, on any entry of the
  login. It needs a percentage: a fresh reading that names the window and its
  reset but no percentage says nothing about room, and the login stays held. A
  Claude `rate_limit_event` can carry a reset time without utilization, and the
  windows a session reports are kept as the login's newest reading and
  [shared](#shared-readings), so such readings do reach idle entries. It must
  also be newer than the reading that put the login past 98%: a twin's cached
  reading taken earlier is older news, not room.
- **The limit resetting.**

A fresh reading at or past 98% keeps an entry out by itself, so it is left as it
is. The active entry keeps its own reading, because only a fresh one moves the
machine. The memory is in the backend process and bounded; after a restart the
next fresh reading rebuilds it.

On 2026-11-16 two machines moved between two logins every few minutes: a fresh
98% weekly reading moved each off one login (`threshold`), and the next check,
reading it idle from an earlier, lower reading, moved back because its week ended
sooner (`soonest-reset`). `agent-accounts/auto-switch-flap.test.ts` replays that
for both limits on Claude and Codex. On 2.39.2-beta, with that hold in place,
Linux host B (x64, 16 cores) and Linux host C (where the other login was the
host login) still cycled the same way: the hold skipped any idle entry whose
reading was fresh, and a fresh weekly window with no percentage counted as room,
so the login came back first in the order.
`agent-accounts/auto-switch-flap-replay.test.ts` replays both machines' sequences, with the reset-only reading, a failed read, an older reading
below 98% and a stale lower one, and checks that a later fresh reading below 98%
or the weekly reset still lets the login back.

### Disputed resets

A login's general weekly limit ends at one time, and that time only ever moves
later: the week ends and the next begins, or a limit reset is spent. A forward
advance alone is valid, even while the old reset is still ahead.
A dispute begins only when a later reading regresses by more than the reset
tolerance (an hour, `AUTO_SWITCH_RESET_TOLERANCE_MS`) to an earlier still-future
reset, or when twin entries of one login disagree within the same check. The
switcher remembers, per login, the weekly resets fresh
readings named, whichever machine took them (`disputedResets` in
`agent-accounts/auto-switch.ts`). Once disputed, while conflicting claims remain,
each entry of the login
carries the earliest and latest of them (`resetRange` on its reading), and a
`soonest-reset` move goes only where it is better on every one: the active
account's earliest reset against the destination's latest
(`decideAutoSwitch`). A disputed login is passed over, not a reason to stay, so
a third account sooner on every reading is still a move. `threshold`,
`five-hour`, `limit`, `signed-out` and `not-included` moves ignore the range.

A reset is remembered until it passes, or for a day
(`RESET_CLAIM_MEMORY_MS`) after a reading last named it, and the switcher logs
`auto-switch.reset-disputed` (provider and spread only) when a login becomes
disputed. Like the hold, the memory is in the backend process and bounded; after a
restart the first contradicting reading can still move the machine once before
the second one disputes it. Every automatic move is now logged too, as
`auto-switch.moved` with its reason, in the essential log
([logging.md](logging.md#the-essential-event-log)), so a machine's own record says
why it moved.

On 2026-11-17, on 2.39.3-beta, Mac B (MacBook Pro, Apple M5 Max, 18 cores)
shared a reading filed under one login (84% weekly, its week ending on the 21st
on every other machine) that matched a different login to the digit: 0%, ending
on the 24th, with the other login's limit-reset grants. Whichever of the two was
newest won ([Shared readings](#shared-readings)), so machines with that login
and one whose week ended between the two moved off it and back (`soonest-reset`
both ways) every time the newest reading changed sides; neither reading was near
98%, so the hold did not apply.
`agent-accounts/auto-switch-reset-dispute.test.ts` replays it on Claude and Codex. How Mac B came to read the other login's usage was not
established; this rule keeps any such reading from moving machines back and forth.

### Paid overage

Detectable, so the rule avoids it, within what a reading can show:

- Claude reports `extra_usage.is_enabled` in the same usage payload Claude Code's
  `/usage` reads. Codex reports `credits` (`has_credits`, `unlimited`),
  `rate_limit.limit_reached`, and on app-server `ordinaryUsageAllowed`.
  `plan-usage/reader.ts` reads these into `PlanUsageSnapshot.paidOverage`.
- An account the provider says is past its included allowance, or one with paid
  usage on and any limit at 100%, is never a destination (`wouldPay`). An account
  past 98% of its weekly or 5-hour limit is out anyway.
- It cannot see an account with **no reading at all**, which ranks last and can
  still be chosen when nothing else has room. A fresh reading then arrives as soon
  as it is active, and it is moved off at the next check, but the resent turn may
  already have started. The same turn is also how a paid account running past its
  limit is noticed: its turn does not fail, so only the between-turns check moves
  it. No real account has confirmed these fields.
- A login with no email is often a pay-per-use API key, one more reason it starts
  unticked (below).

### Resending what the limit stopped

The stopped prompt stays in the conversation, so a resend is one labelled
continuation in the same session rather than the prompt again: it cannot run the
prompt twice, and a turn that got partway continues rather than restarts. A bridge
keeps its account until idle, so a resend waits (bounded, 30 minutes) for other
turns holding that bridge, and a workflow drops its cached provider so that its
next dispatch reconnects, which is what moves the bridge. Activity observation
(`hasObservedLiveWork`) only sees native turns, so a workflow also counts the turns
its own polls last saw running on the provider its reviewers share
(`trackRunningTurns`). A bridge reports a failed turn by throwing, so that poll is
what ends a turn's count; otherwise a stopped turn held back its own resend for two
minutes. Workflow providers on one bridge read each other's counts. A native tab
beside a Multi Review still cannot see the review's turns, so its resend can
replace the bridge a reviewer's turn is on. That turn continues through its
restart path, spending its one restart continuation; making activity observation
see workflow turns would change what every bridge replacement waits for, so it is
left until it shows up in use.

- **Native tabs** (`native-agent/usage-limit-resend.ts`) work from the activity
  sweep's turn-end edges. The request id is derived from the stopped request
  (`usage-limit-resend:<n>:<root>`), so a repeated observation or a restart finds
  the dispatch journal entry rather than a second turn. Only a `failed` outcome
  qualifies: `interrupted` (the user stopped it), `superseded` (a later prompt),
  `unknown` and `pending` are never guessed at, and everything is checked again
  inside the session's mutation fence, so a prompt or Stop landing meanwhile wins.
  A queued prompt waits behind the resend instead of being parked on the old error,
  for at most 45 minutes. A stop from before a backend restart is never resent: a
  first observation is not an edge. A turn this leaves stopped is handed on, and may
  be offered a resume; see [Resuming at the reset](#resuming-at-the-reset).
- **A native resend's mode** is the one its turn ran in
  (`PersistedNativeAgentSession.lastDispatchedTurn`), not the session's controls. A
  prompt can state its own mode without changing them, so reading the controls sent
  a planning turn back as Build, and on Claude with `bypassPermissions`. A turn with
  no record stays stopped rather than guess.
- **Tabs stopped together** send one at a time per bridge, because the first send
  replaces the bridge and the second would otherwise go over the connection it closed
  and read as a failed send.
- **Workflows** ask `provider.usageLimitStop` where they would fail a turn, at the
  same place as the restart continuation: reviewers and graph agent nodes in
  `AgentBranchRunner`, Multi Review's steps, build stages and build consolidation.
  A result the turn already submitted is accepted rather than run again. Otherwise
  the same session continues under a new request id (`usageLimitResends`, durable
  on the record), and `wait` looks again on the next pass.
- **The bound.** At most `MAX_USAGE_LIMIT_RESENDS` (3) per stopped turn, and each
  needs a fresh reading to confirm another account used up. An account that refuses
  for any other reason stays stopped, whichever limit it was. A failed send is left
  as it stopped; there is no retry. A native tab's resume at the reset counts against
  the same bound.

A workflow's continuation keeps its turn's mode without any of this, because each
owner resends with its stage's own options: a read-only reviewer stays `dontAsk`.

A turn that stopped because its account was signed out is not resent, whatever
the machine moves to. A build's step is the exception:
[Steps that go on by themselves](#steps-that-go-on-by-themselves).

A goal's turn is resent like any other, and the goal itself stays paused until the
user resumes it. A public CLI run still settles `failed` on the stopped request,
because its completion is request-specific. Coordinator conversations, feature
planning, the goal verifier and graph describe sessions are not resent.

### Resuming at the reset

A native Claude or Codex tab that a usage limit stopped, and that no other account
continues, can continue when the limit resets. The tab shows when that is and a
**Resume at reset** button. With **Resume work when a usage limit resets** on
(Settings → General, `usageLimitAutoResume`, off by default) the resume is set without
a click. While one is pending, the tab says when it will resume and offers **Cancel**.
Tabs of other agents, terminal tabs, coordinator conversations, pipelines and Multi
Review are not covered.

`NativeAgentUsageLimitResumes` (`native-agent/usage-limit-resume.ts`) does all of it in
the backend, so no window has to be open. The rules it shares with the card are in
`@orkestrator/protocol/usage-limit-resume`.

**The record.** `usageLimitStop` on the native agent session holds the stopped request,
its reset and one of four states. It counts only while that request is still the last
one sent in the conversation, so nothing has to clean it up. Every change raises its
`revision`. Cancelling brings back the content the record had before, so the tab
compares revisions, not content, to tell whether its session's state is newer than the
answer to its own click.

| State | The tab shows |
| --- | --- |
| `available` | The reset and **Resume at reset**, or **Resume now** once it has passed |
| `scheduled` | When it resumes and **Cancel**; `waitingFor` says what holds it once it is due |
| `ask` | It was set but not sent (over a day late, or refused five times), and **Resume now** |
| `unavailable` | Why there is no offer |

The tab reads it with the rest of the session's state and changes it with
`set_native_agent_usage_limit_resume` (`schedule`, `now` or `cancel`). It is hidden
while a send is unresolved, because that card already asks what to do.

**Which reset.** The account the turn ran on is read afresh. Its general weekly or
5-hour limit has to be used up, and the reset is the one the provider names; with both
used up, the later one. A reset is never worked out from the length of a limit. So
there is no offer, and the tab says why, when the provider names no reset, when both
limits have room (another limit stopped the turn, such as a model's own), when a
container signs in by itself, or when usage cannot be read. An unreadable account is
read again for ten minutes first. A recent reading is reused only when it showed the
account at its limit. One that showed room can predate the stop, so usage is read again.

**At the reset** (and 30 seconds, because providers publish it a little early):

1. The account the next turn would run on is read again. If it is still at a limit,
   nothing is sent and the resume moves to the new reset. If it cannot be read, the
   resume waits and looks again. If the turn would be paid for, it is not sent.
   Storage's lease on the conversation then covers one more check: the login the
   environment would send with has to be the one that was read. If it moved in between,
   nothing is sent and the new login is read.
2. The work continues with the resend's own message and request id
   (`usage-limit-resend:<n>:<root>`), in the same conversation and in the mode its turn
   ran in. So a switch and a reset can never both continue one turn, and both count
   towards the limit of three.
3. Tabs of one provider go one at a time, 20 seconds apart, counted from the send and
   not from when its usage read began.

**At most once.** Storage records the request id before the provider sees it. After a
crash in between, that send is parked, and nothing here sends while one is parked: the
provider's own journal settles it, or the user does with Retry or Discard. A send the
provider lost track of is never repeated.

**What cancels it.** Any other request in the conversation, in a write made before the
provider sees it: the user's message, sent or queued, but also agent mail or a goal's
turn. A message the provider then refuses has still cancelled it, and the offer comes
back. A message Orkestrator itself holds back was not sent and cancels nothing. Stop
cancels it too, up to the moment the send leaves. Turning the setting off drops what the
setting set, within a minute, and keeps what the user set by hand. The setting is also
read again right before a resume it set is sent; while it cannot be read, that resume
waits.

**A steer Claude had not read.** While one waits
([native-agent-service.md](native-agent-service.md)), no resume is sent or set. If it was
read, the resume goes on. If it was not, it returns to the queue as a message of its own,
which cancels the resume; the offer moves to the turn the steer had joined.

**An account switch.** A switch that continues the turn wins, because it is asked first
and uses the same id. When the machine moves by itself later, each pending resume of
that provider is looked at once, and continues there if that account has room.
Otherwise it keeps its reset, also when the provider refuses that early send, which does
not count as one of the five tries. A manual switch does not start one early; at the reset
the account then active is the one read.

**Restarts.** Pending resumes are loaded at startup. One whose reset passed less than
24 hours ago is sent, after ten seconds. A later one asks. If they cannot be loaded, the
load is tried again, less often each time, until it succeeds. A stop this backend did not
see happen is only offered, whatever the setting says. That includes one recorded as
unreadable less than ten minutes before: it is read again for the rest of that time.

The service calls `start()` once and `stop()` on shutdown. Its one timer runs only
while something is waiting and never sleeps longer than a minute, so a machine that was
asleep catches up.

### Proving the resend without a billed turn

`mise run verify:accounts:resend-live` (`apps/backend/tests/account-switch-claude-live.test.ts` and `account-switch-codex-live.test.ts`,
slow tier) runs a real `OrkestratorBackend`, the bridges' built `dist` and the pinned
Claude and Codex CLIs in a throwaway HOME, with fixture logins for two accounts. Only
the provider's servers are scripted: a local model endpoint, reached through
`ANTHROPIC_BASE_URL` and Codex's `openai_base_url`, and the two usage endpoints,
answered by a replaced `fetch` that refuses any other host. It never reads a real
login, and its model endpoint answers everything, so no turn is billed.

| Scenario | What it shows on each pinned CLI |
| --- | --- |
| Native tab | The refusal's process exits, a new bridge starts on the other login, and that login's request carries the stopped prompt once, from the shared transcript, then the continuation |
| Planning turn | A plan prompt in a Build session is resent in plan mode |
| Two tabs stopped together | Each continues once, over one replacement |
| A 5-hour refusal | Continues on the other login, as for a weekly one |
| A refusal for any other limit | Neither limit reads out, so nothing moves and one call is all there is |
| Every account out | One resend, refused, then nothing |
| Multi Review preparation, build stage, graph agent node | The same continuation through each owner's own resend |
| Two reviewers on one bridge | Each continues once, over one replacement, still `dontAsk` |

The reviewer panel is a graph of only that node, because reaching a real Multi Review's
panel takes a preparation result and a validation run first. `AgentBranchRunner` runs
both. It says nothing about what a provider really sends or when: the refusal is
fixture HTTP, though the words are the CLI's own. The pinned Claude CLI, given a 429
with `anthropic-ratelimit-unified-status: rejected`, ends the turn with "You've hit
your weekly limit · resets …" or "You've hit your 5-hour limit · resets …", and
without the `representative-claim` header it retries instead. Real refusals were
in to-do 1250 (retired 2026-11-10) and are now in the manual-test checklist,
to-do 7568.

### A conversation that began on another account

From Claude Code 2.1.339 a print or SDK run stops before it continues a
conversation another account or API key began. The owner is the
`session-owner` row (account and organization ids) the CLI writes into the
transcript, which every account reads through the shared `projects`, and the
stop is rolled out by Anthropic's servers. Research, probe and options:
[the failover report](../reports/2026-12-11-claude-account-switch-failover.md).

- **Every Claude bridge resume carries `--allow-account-switch`**
  (`claudeResumeExtraArgs` in `bridges/claude-bridge/src/services/claude-account-switch.ts`,
  through the SDK's `extraArgs`), the documented "continue on the current
  sign-in" option of 2.1.341, on each turn's query and on the rewind control
  query. A bounded `--version` probe checks a bare `claude` on PATH before
  launch. Older CLIs and PATH probes that fail or return an unrecognised
  version omit the flag. `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG` is not used: it
  is not on the CLI's environment-variable reference and would reach any
  interactive `claude` that inherits it.
- **A refusal anyway is named.** The CLI still refuses a conversation that has
  been in an organization that keeps conversations for a limited time, and a
  CLI that dropped the flag would refuse every switched conversation. The
  bridge recognises both by their wording on resume, in a result's errors or the SDK's
  stderr tail, and shows a specific notice in the transcript and as the
  session error (`classifyClaudeAccountSwitchRefusal`) instead of the CLI's
  text, which suggests CLI flags.
- **Cross-organization moves are allowed** (user decision, 2026-12-11).
  Settings says, beside Claude's automatic-switching tick, that a conversation
  may continue on any included account, which shares its history with that
  account. Claude's account settings also disclose history sharing before a
  manual switch, including when the selected account is excluded from
  automatic switching. Prompt cache and earlier thinking do not carry across
  organizations, whatever the mechanism.
- `verify:accounts:resend-live` cannot see this gate: its scripted servers
  never turn the rollout on. The two-account checks are in the manual-test
  checklist (to-do 7568), and the upgrade runbook checks that `claude --help`
  still lists the flag.

### Manual switches pin

`set_active_agent_account` is every switch from outside this feature: Settings, the
agent panel, the Machines overview and a coordinator. While the tick is on it pins
the account in the same write as the switch (`autoSwitch.<platform>.pin` in
`agent-accounts.json`), and automatic switching stays off on that machine until the
user ticks it again. The tick is shared and the pin is one machine's, so ticking it
ends the pin only on the machine being shown (`resume_agent_account_auto_switch`),
and another machine's pin stays until the user ticks it there. The feature's own switch
(`applyAutomaticAccountSwitch`) never pins, and gives way when a pin or another
active account got in first. The state is on `AgentAccountsSnapshot.autoSwitch` as
`off`, `automatic` or `pinned`, with `lastSwitch`, and shows in the account settings,
the Machines overview and the agent panel.

### Ticks across machines

The main tick and the per-account ticks are the inherited setting
`agentAccountAutoSwitch` ([command-nodes.md](command-nodes.md#settings)): emails and
flags only, no account id and no credential. Each machine applies them to the
accounts it has. A whole-config save never writes them
(`updateAgentAccountAutoSwitchSettings` is the one writer), so a settings form or a
coordinator cannot undo the other. Pins stay on their machine, as does each
machine's own decision to move: nothing here makes machines use the same account.
A leaf refuses a change to the ticks its command node holds rather than saving a copy
that stays overridden, so a client sends them to the command node.

- **An account with no email** cannot be matched across machines. It starts unticked,
  its tick is kept in that machine's `agent-accounts.json`, and it never travels.
- **An older leaf** drops the key (`pickInheritedGlobalSettings` keeps only keys it
  knows) and keeps working without the feature. Settings shows it no ticks, and
  nothing sends it a command it lacks.
- **An older command node** sends no ticks, and a snapshot's omitted keys read as
  product defaults, so a newer leaf is off while attached to it, with its own value
  kept underneath.

### Coordinators

`list_provider_accounts` shows each provider's state and each account's
`autoSwitchIncluded`, and `set_account_auto_switch` changes the ticks, without an
approval because it is a setting rather than a switch. On a leaf the tool says the
shared ticks belong to the command node, which it cannot reach from there, and can
still end that leaf's pin and change the tick of an account with no email. A
coordinator's own `switch_provider_account` still needs an approval unless a
self-timer or the [standing permission](#switching-without-asking) carries it, and
pins like any other. Each automatic
switch tells the open main coordinators in use through the mail store: those with
unfinished work or a turn in the last day, never Orkestrator's own conversation, which
takes no notices. A leaf's notice of a switch over a day old is dropped, and one a
coordinator refuses for good is settled rather than retried
([Node mail](agent-messaging.md#node-mail)). It follows
[Who hears a notice](coordinator.md#who-hears-a-notice): on a leaf the command
node's coordinators hear it through the leaf's outbox, which keeps it across a link
drop, and the leaf's only for repositories the command node lacks. The leaf no
longer emits `AGENT_ACCOUNT_AUTO_SWITCHED_EVENT` (the event stays registered in the
`accounts` domain but nothing sends or reads it). A notice never delays
a switch, and an automatic switch notice starts no coordinator, because it belongs to
no repository. Nor does it wake one: it rides along with the coordinator's next
delivery (`rideAlong`, [agent-messaging.md](agent-messaging.md#scheduling)). The
coordinator's transcript draws it as one line, old account to new, as soon as it
arrives, from the coordinator's mailbox until a delivery carries it, rather than a mail
tile and a reply.

A session stopping on a usage limit is a separate notice
([Usage-limit stop notices](coordinator.md#usage-limit-stop-notices)), and it can
move the machine: when the coordinator that should hear it is on the limited login,
matched by provider and email across machines, `moveOffLimitedAccount` moves this
machine first so the coordinator can run. It is this switcher's own path, so it never
pins, and it gives way to a pin, to automatic switching being off and to having no
account with headroom. Every entry with the limited email counts as limited. In those
cases nothing moves, no turn starts, and the notice is kept and says why.

## Machines

Every machine (node) has its own registry, host logins, account directories
and active account per platform. Nothing moves a credential between machines
(see [command-nodes.md](command-nodes.md#settings)); each machine signs in for
itself. Where each surface acts:

- **A leaf's workspace** talks to the leaf, so the transcript sign-in card,
  in-tab sign-in and the agent information panel act on the machine the
  session runs on. With more than one machine, the card and panel name it.
- **Settings** belongs to the command node. Each sign-in section (Claude and
  Codex accounts, Grok, Pi, Antigravity, OpenCode providers, Cursor sign-in, GitHub CLI) sits under a
  "Sign-ins on" machine picker (`AccountMachineScope`). It defaults to the
  machine on screen; closing Settings forgets a choice. Another machine is
  asked on its own scope while the window holds it warm or live, otherwise
  through the command node (`invokeOnMachine`, then `portalStore.invokeOnNode`,
  so an ambiguous routed write reports an unknown outcome rather than
  retrying); the command node itself through the command scope
  (`machine: null`); an omitted
  target follows the current workspace's backend. A sign-in runs on
  the chosen machine, and its link opens in this client's browser. That
  includes Cursor: `cursor_sdk_login_start { openBrowser: false }` starts its
  login child with `NO_OPEN_BROWSER`, and the settings pane opens the link
  with `openInBrowser`. Cursor's sign-in polls for approval, so it completes
  from a browser on any machine. An older client omits the flag and the
  machine's own desktop opens the link, as before.
- **Settings → Machines → Agent accounts** shows every machine against Claude
  and Codex, with each machine's active account and a switch
  (`list_machine_agent_accounts`). The command node asks each enabled machine
  for `list_agent_accounts` and `read_host_agent_sign_ins` in parallel, eight
  seconds each; one that cannot answer shows as not connected. A node in leaf mode lists only itself,
  and a leaf's own window shows the section with that one row (its machines
  are its command node's to manage). Each machine's own settings dialog shows
  its row. Registry changes reload the
  overview so attached and removed machines are reflected immediately. Peer
  account summaries and live sign-in rereads are rebuilt from validated fields;
  a malformed account row shows an error for that machine.
  - **Live.** Every machine announces a change to its accounts as
    `agent-accounts-changed` `{ platform }` (`AGENT_ACCOUNTS_CHANGED_EVENT`):
    a switch, an added, renamed or removed account, a renewed login. The
    event never carries the state. The overview watches each listed machine
    through the command node's relay (`subscribeNodeEvents`, so the command
    node's own events arrive directly) and re-reads only that machine, with
    `list_agent_accounts` and `read_host_agent_sign_ins`, on an event or a
    resync. Each machine is re-read once its subscription is in place, which
    covers a change between the overview read and the subscription. A
    sign-in made outside Orkestrator is never announced; the refresh button
    and reopening still re-read everything.
  - **By account.** A toggle groups the overview by email instead of by
    machine: each login, the machines it is on, which of them use it, a
    switch to it on a machine that has it, and a sign-in (that platform's
    settings, on that machine) on each connected machine that lacks it. A
    login without an email cannot be matched across machines and is listed
    alone.
  - **Preferred login.** A star on an email group in By account makes that
    email the platform's preferred login (`set_preferred_agent_identity`
    `{ platform, email | null }`). The machine answering the overview keeps
    it in its own `agent-accounts.json` (`preferred`) and returns it with
    `list_machine_agent_accounts`; it is an email only and is never sent to
    another machine. Above both views a line per platform says how many
    machines use it and how many lack it, with a switch for every machine
    that has it but uses another. By machine, a cell off it shows **Use
    preferred** where the machine has that login and **No preferred login**
    where it does not. The preferred login switches nothing by itself: a leaf
    adding or removing a login, or a machine coming back online, never changes
    which account it uses. A switch changes which subscription pays for the
    machine's next prompt, so it is the user's act, made with someone present
    (one click on **Use on N more machines**); a leaf that switched itself on
    attach, on a new login or on a late or out-of-order sync would do it
    unseen. [Automatic switching](#automatic-switching) is a separate,
    explicit opt-in, and it follows limits and reset times rather than this preference. A preference change made in another client shows on the next full
    read (opening the page or the refresh button), not live. A machine's own
    settings dialog does not flag its row. Older command nodes reject the
    command, so the star reports an error there.
  - **Grok and Pi** have no accounts. Each machine reports whether it has a
    login a local bridge would use (`read_host_agent_sign_ins`,
    `agent-sign-ins.ts`), from files and variable names only, never a value:
    for Grok the bridge's own rule (`XAI_API_KEY`, an auth-provider command or
    `$GROK_HOME/auth.json`), for Pi the provider ids in `~/.pi/agent/auth.json`
    and then a common provider key in the backend's environment. Nothing is
    checked against the provider, so an expired login still reads as signed
    in. The command node rebuilds another machine's answer field by field,
    and a machine that predates the read shows no Grok or Pi column.
    "Sign in on <machine>" selects the machine and opens its platform
    [sign-in card](#settings-sign-in-card), even without a running environment.
- **The agent information panel** places account controls below usage. It reads
  `get_native_agent_session_account` for container or unknown-source messages
  and pending moves to a newly active account. When the machine holds multiple
  logins, it offers a machine-wide active-account switcher, except for isolated
  containers. It shows read or switch errors. Outside isolated containers, it
  offers **Manage accounts** or, with at most one login, **Add an account**,
  opening the platform's Settings section. Claude reauthentication lives in
  Settings. The composer shows no account control. The panel re-reads on its own machine's
  `agent-accounts-changed` (`useAgentAccountsChanged`), on event-stream reconnect,
  when opened, and when the turn or bridge changes. Reads are fenced against
  newer requests, and a different environment or provider starts with fresh state.

## Terminal tabs

Local terminal tabs start with `CLAUDE_CONFIG_DIR`/`CODEX_HOME` pointing at
the active accounts (`activeAgentAccountShellEnvironment`); nothing is set for
host logins. A terminal keeps the account that was active when it opened.
Claude tmux mode exports the active Claude account per session, because a
local tmux server keeps the environment it was first started with. A container
terminal is handed the active login when it opens (see
[Containers](#containers)); one opened while that platform has live work, or
one already open, keeps the login the container held.

## Qualification

Summarised from to-do 0003, retired on 2026-11-13 (the whole record is
`git show 17d28238c:docs/todo/agent-engines/0003-agent-accounts-and-sign-in.md`).
The live runs used disposable `dev:test` profiles and made-up logins in
throwaway directories on 2026-10-26 (macOS, Claude Code 2.1.310, Codex
0.164.0); no real login was signed out, renewed or written.

- **Auth states.** Every state renders in the per-session account card and in
  the settings sign-in card for every enabled platform
  (`AgentInfoButton.test.tsx`, `AgentSignInCard.test.tsx`,
  `e2e/GlobalSettings.spec.ts`).
- **Codex sign-out and sign-in.** Sign-out locked the composer and offered
  **Sign in to Codex**; the browser and device-code flows started, and
  **Cancel sign-in** made app-server close its login listener; a login stored
  outside the tab unlocked it within one 10-second read. Approving a real
  sign-in needs a person and is in the manual-test checklist.
- **An expired Claude login mid-turn** ends the turn with Claude's own 401
  reply, a warning and the pinned sign-in card, never a spawn failure (see
  [Turn-time auth notice](#turn-time-auth-notice)).
- **Usage windows after a switch.** Live for Codex; for Claude by unit test
  (see [Plan usage](#plan-usage)).
- **Switching gaps.** A container from an image without staged inputs picked
  up the active added accounts at boot; a container terminal opened after a
  switch received the new login while other containers kept theirs; and
  `dev:test` from a shell whose `CLAUDE_CONFIG_DIR` names an added account ran
  on that account.

The runs found four defects, each fixed with tests: Claude's sign-in card did
not appear for an expired login; a locked Codex tab did not notice a login made
elsewhere; a Codex tab lost its conversation when its bridge was replaced after
a switch (now `CODEX_BRIDGE_STATE_DIR`, see [Switching](#switching)); and a
Codex `needs-auth` notice could never clear.

## Provider behaviour relied on

Checked against Claude Code 2.1.283 and Codex 0.158.0, except where a line
names another version.

- Claude's Keychain service for a config directory is
  `Claude Code-credentials-<first 8 hex of sha256(CLAUDE_CONFIG_DIR)>`
  (`claudeKeychainService`). The hash is over the literal string, so a
  symlinked or trailing-slash spelling is a different entry, and setting
  `CLAUDE_CONFIG_DIR=~/.claude` explicitly reads as signed out. Account
  directories are therefore always built the same way (`agentAccountHome`),
  and the host login never sets the variable. Without a Keychain entry Claude
  falls back to `<dir>/.credentials.json` and does not migrate it while it
  stays valid (2.1.310 writes it to the Keychain entry after a failed
  refresh; see below).
- With `CLAUDE_CONFIG_DIR` set, `.claude.json` and its `mcpServers` are read
  from inside that directory only.
- Symlinked `projects/`, `CLAUDE.md` and `skills/` load, and `claude --resume`
  from a second directory resumes the first directory's session.
- Claude keeps HTTP MCP server OAuth logins (`mcpOAuth`) inside the same
  Keychain credential as the account login, so each added Claude account signs
  in to those servers again.
- Codex keeps its login in `$CODEX_HOME/auth.json`. Its `chatgptAuthTokens`
  login needs the `experimentalApi` capability, which account-management bridges leave off,
  and is memory-only.
- Codex 0.164.0 accepts the access-only `auth.json` in a local home: `codex
  login status` reads it as a ChatGPT login and backend requests carry its
  access token. It refreshes proactively only once the access token is
  within five minutes of its `exp`; `last_refresh` counts only for a token
  without a readable `exp`. Inside that window, or after a 401, it tries the
  blank refresh token once, the attempt fails, and the file is left as it
  was. A coordinator is replaced at the same five-minute lead
  (`TOKEN_REPLACEMENT_LEAD_MS`) when next used while idle, so only a turn
  running across that point sees the failed attempt. Checked offline with
  `scripts/codex-access-only-auth-probe.ts` on 2026-10-25.
- The Claude Agent SDK's `accountInfo()` returns the login's email (0.3.309,
  host OAuth login, with organization, subscription type and API provider;
  checked 2026-10-25). The panel still takes the email from the account
  registry, which has it before any session starts.
- The Cursor SDK's login (1.0.40) skips spawning the system opener when
  `NO_OPEN_BROWSER` is set or an SSH variable is present, and still publishes
  the URL (`bridges/cursor-bridge/src/login-no-open-browser.test.ts`).
- With `sessions/` symlinked, a second `CODEX_HOME` with a fresh state
  database lists, resumes and continues the first home's threads.
- Claude Code 2.1.310 (checked 2026-10-26 with a throwaway
  `CLAUDE_CONFIG_DIR` holding a made-up OAuth login with a future
  `expiresAt`): `claude auth status` and the readiness probe read it as signed
  in, and a turn ends with an assistant reply carrying
  `error: "authentication_failed"` ("OAuth session expired and could not be
  refreshed" from `claude -p`; "Failed to authenticate. API Error: 401 OAuth
  access token is invalid." through the bridge). After the failed refresh the
  CLI wrote the credential, blanked, to that directory's hashed Keychain entry
  and removed `.credentials.json`.
- Codex 0.162.1 app-server with an invalid API key (checked 2026-10-26):
  `codex login --with-api-key` stores it unchecked and `account/read` reports
  it signed in. A turn retries and then fails with
  `codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } }`
  (`responseStreamDisconnected` with 401 on the retries), not `unauthorized`,
  and sends no `modelProvider/authRecovery*`, so no `auth` notice is raised.

Coordinator authority: `set_account_auto_switch` may change email-matched inclusion ticks,
enable automatic switching, or end a machine pin when the user explicitly requests it.
These controls delegate subscription selection and bounded recovery from the 5-hour
and weekly limits to the backend. They do not use the single-account switch approval request. No-email
accounts require the user to include them in Settings; coordinator tools refuse to
include them. Excluding such an account remains available.
