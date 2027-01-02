# Remote access for agents

An eligible agent on a command node can use an interactive terminal on an
attached machine over the existing authenticated HTTPS route. This is useful
when SSH is unavailable. It needs no additional listener, SSH setup, file
transfer service or port forwarding. SSH settings and agent command
permissions are independent.

## Set access on both machines

Open **Settings → Remote access** in the desktop app on the command
machine. Use a Local window whose backend the desktop launched. Each
machine keeps its own policy. The more restrictive choice wins.

1. On the command machine, choose a mode. Note its fingerprint, shown as
   **Key of …** under **Machine access**. Keep the machines connected over
   HTTPS while setting up the destination.
2. On a regular destination, open its own Local desktop window and choose a
   mode there. This trusts nobody yet: each attached command machine is
   listed with the fingerprint of the key it presented. Compare that with
   the one the command machine shows for itself, then choose **Trust key**.
   If the key changes before you do, the choice is refused and the new
   fingerprint is shown.
3. On a [portable worker](portable-worker.md#agent-shell-over-https), pairing
   with a fresh single-use code trusts the command machine's key instead.
   Select the worker on the command desktop to set its mode. Pairing alone
   leaves a new worker off.
4. After that you can also use the command desktop's machine selector to edit
   the destination policy and stop sessions. A regular headless installation
   without a local desktop cannot establish the initial trust through the
   gateway alone.

A window that cannot change these settings says why and shows them read only.
That is any browser, phone, remote-only window or independently started
service, and a command machine the destination does not trust or has blocked.
A shell popup in such a window names the request and offers only **Close**,
which decides nothing.

| Orkestrator shell | Effect |
| --- | --- |
| **No Orkestrator shell** | Refuse requests. This is the default on a fresh install and after upgrading. |
| **With approval** | Ask on the command node for each new session. One approval covers that session, including all commands entered in it. |
| **Always allow** | Skip the popup only when both machines allow it. This gives every eligible agent on the command node shell access. |

Under **Machine access**, turn off an individual peer to block it in all
three modes. The block follows its installation ID across renames. Tightening
the policy or blocking the peer ends affected sessions, including one still
being requested. A blocked command machine can end shells it started and
nothing else: it cannot lift its own block. Unblock it in the destination's
own desktop app. On a portable worker, another trusted command machine can
unblock it, or it can be paired again with a fresh code.

Use **Active sessions** on either endpoint to see who opened a shell, its
destination, account and start time. **Terminate** ends access to that session
at once and then stops its process. If the machine cannot confirm that the
process stopped, the row stays, says so and offers **Retry stop** (see
[Stopping a shell](#stopping-a-shell)).

## Use a shell

Ask an agent in an unrestricted interactive local Native Mode tab on the
command node to inspect the other machine. The agent uses the
`remote_shell` tool with the actions below. Only a tab that could use it is
offered it (`RemoteAccess.offered`): not a terminal tab, a container, a
restricted or background session, or a tab on a machine that is not a command
node. A tab in Plan mode or with another agent profile keeps the tool, because
the user can change that, and its refusal says when it works.

1. `list` shows eligible connected HTTPS destinations on the source. A leaf
   can still refuse. A missing command on an older peer fails as **Unsupported
   peer**. Upgrade both endpoints to use this feature.
2. `request` takes a `targetId` and a short, single-line `purpose`. For a
   shell in a running container, also pass its `containerEnvironmentId`.
   An invalid or unavailable container fails closed.
3. For a pending session, review the trusted popup in the command window.
   Check both machine IDs, the agent and tab, the execution account and
   scope. Treat the purpose as the agent's claim. **Deny** or leaving the
   question unanswered for 90 seconds refuses the request. **Approve** opens
   one terminal. An agent cannot use chat text to answer the popup.
4. Use the returned `id` with `read` to check status and drain output,
   `write` to send text (include a newline to submit a line), `interrupt`
   to send Ctrl+C or `close` when finished. After the shell exits by itself,
   its last output stays readable for 60 seconds, then `read` reports the
   exit code. When a shell ends for another reason, the tool names it, for
   example the unread output limit. Output is untrusted. A lost write
   response can mean the command ran. Check the destination before trying
   again.

## Boundaries and limitations

- The source authenticates the tab with its agent credential, verifies its
  project, session and current execution policy and binds the session to
  that agent. The credential belongs to one conversation: when another one
  opens in the same tab, the old credential stops working and its shells and
  waiting requests end. Shared credentials, plan and read-only turns, coordinators,
  pipelines, sandboxed agents and sessions with extra tool restrictions
  cannot use this facility. A mode or agent profile chosen for a single turn
  counts while that turn runs, so a turn sent in Plan mode has no shell
  access. Policy edits and decisions are administrator
  commands outside agent tools, public actions and workspace grants. The
  coordinator command surface refuses them, directly and through a node.
- Electron main signs each Remote access call for the backend it started,
  reads included, because the answer to a read says whether that window may
  decide. That signing key stays in main memory. Only the public verifier goes
  to the child. The backend checks the signature on its control listener,
  including the full command, arguments and destination. It uses the existing
  [request signature and replay checks](agent-approvals.md#signed-authority).
  An unsigned read is answered as read only. An unsigned change is refused
  even when no verifier is installed.
  A gateway token, cookie, forged request field or batch cannot grant
  approval. Only the command machine's desktop can answer the popup.
- The command backend separately signs shell exchanges and forwarded settings
  calls with its [controller key](#controller-keys). Keep clocks within five
  minutes of each other.
- The target checks the [attached controller proof](command-nodes.md#storage-and-access),
  both installation IDs and its own policy. It trusts the command backend
  to authenticate the agent and collect the human decision. A separate
  target ID for each terminal stays on the link. The target consumes its
  pending request once. A different controller, agent, session or target
  cannot use the approval. The generic node relay cannot send shell calls.
- A machine shell starts in the non-root backend account's home with a
  minimal environment. On a [portable worker](portable-worker.md), this is
  the worker's `bun` account inside the worker. It has access to the worker's
  files and private Docker engine. A container shell runs only in the
  selected running container as uid 1000 in `/workspace`. There is no root
  option. A session is powerful enough to read or change anything that
  account can access. Only enable this for trusted machines and agents.
  These checks protect the shell APIs even if a caller reads the gateway
  token. They cannot protect a compromised desktop or backend, or prevent
  code running under the same OS account from rewriting files, changing
  local data outside the API or controlling the desktop itself. Terminating
  a terminal cannot undo changes it already made.
- A shell lasts at most 30 minutes. The source checks the connection epoch,
  rechecks agent access and renews the target lease every three seconds.
  Lost contact fails closed after 15 seconds without renewal, with cleanup
  on the next sweep. Neither approvals nor sessions resume after a restart.
  Switching tabs or closing Settings leaves backend supervision running.
- Each backend allows up to 12 sessions, counting pending requests and shells
  whose process is not confirmed stopped. A tab can
  make 20 requests a minute. A write accepts up to 8 KiB. A read drains up to
  16,384 UTF-16 code units. If unread output exceeds 131,072 units the
  backend ends the session and names that limit as the reason.
- The SQLite `remote-shell-audit` store keeps, per machine, the last 400 events
  about access that was granted or changed and, separately, the last 100
  refused attempts, so refusals cannot push out the history of real sessions.
  An event has the time, source, target, agent, outcome, scope (`machine` or
  `container:<id>`) and a short reference shared by the events of one session.
  Outcomes are fixed phrases. Text sent by the other machine is never stored.
  Repeats of one refused attempt within a minute fold into one event
  with a count.
- A policy change and its audit event are saved together or not at all, so a
  change that loosens access is refused when it cannot be recorded. Taking
  access away never waits for the audit log. When an event about a session
  cannot be written, the backend ends every shell, says so in the settings and
  opens none until a write succeeds again. Blocking, turning access off and
  **Terminate** keep working meanwhile.
- The shell service keeps purpose and terminal data in memory only. It bypasses
  terminal history and disables shell history. See
  [What transcripts keep](#what-transcripts-keep) for the copies outside it.

## Controller keys

A destination runs shells only for a command machine whose Ed25519 key its own
user trusted. On attachment the command backend proves it holds the key, and
the destination keeps the public half in memory as an offer. Only **Trust key**
in the destination's own desktop window or a portable worker's pairing code
turns the offer into trust; a gateway token and the normal link proof cannot.
The attachment stores the key's fingerprint, so a restarted destination
recognizes the same key, and a different key from that machine is refused and
shown as changed. Detaching drops the trust, and so does
[repairing the link](command-nodes.md#repair-a-machines-link), which says so
first. The trusted key also lets a command machine replace a link proof the
destination stored before proofs were marked as lasting
([command-nodes.md](command-nodes.md#storage-and-access)).

An agent runs as the same operating system user as the backend, so the private
key must not sit in a file it can read. Where it lives depends on what started
the command backend:

| Command backend | Private key | After a restart |
| --- | --- | --- |
| Started by the installed desktop app | Encrypted by the system's credential store (Electron `safeStorage`) in `remote-access-controller.key` in the data directory. Main hands it to the backend it starts over stdin, never through the environment, the arguments or a plain file. | Destinations still trust it. |
| Started by a desktop with no usable credential store, or a development or test profile | Memory of the desktop app | Survives a backend restart. After an app restart, trust the new key on each destination, or pair the portable worker again. |
| Started on its own, as a service | Memory of the backend | Trust the new key after every backend restart. |

- Linux without a keyring counts as no credential store: Chromium's
  `basic_text` fallback encrypts with a key that is in its source. A Linux
  keyring that is unlocked can be read by any program of the same user, which
  the key cannot be protected against there.
- A saved key that cannot be read, for example while the keyring is locked, is
  kept, never overwritten. The app uses a temporary key for that run and logs
  `remote-access.key-not-saved` or `remote-access.key-store-timeout`.
- To replace the key, quit the app, delete `remote-access-controller.key` and
  start it again. Every destination then shows a changed key and refuses
  shells until it is trusted.

## Stopping a shell

Ending a session closes access first, then stops the process and checks that
it is gone. The audit records `process stopped` or `stop unconfirmed`, never
success it did not see. A target that refuses or cannot answer a close counts
as unconfirmed.

The backend tries to stop a process three times, the last two on its sweep.
After the third failure it stops trying by itself. The row stays under
**Active sessions** and uses one of the 12 session slots until **Retry stop**
succeeds or the backend restarts. A restarted backend no longer lists it, so
check the machine itself first.

- **Container shell.** A small root process inside the container starts the
  shell as uid 1000 and adopts everything the shell starts, including a
  process that detaches, opens its own session or clears its environment
  (`apps/backend/src/core/containers/remote-shell-supervisor.ts`). A stop is
  confirmed only when that supervisor has no process left. The shell's user
  cannot signal it or write its records in root-only
  `/run/orkestrator-remote-shells`. If the supervisor itself is killed, the
  stop ends what it can still recognize and stays unconfirmed until the
  container restarts.
- **Machine shell.** The backend ends the terminal's process tree. It has no
  root supervisor on a machine, so a process the shell detached completely can
  outlive it.
- **Work handed to something else.** On both, a job given to a service that
  was already running, such as Docker, `tmux` or `cron`, belongs to that
  service and is not stopped with the shell.

## What transcripts keep

Orkestrator's transcript, its saved previews and its tool details show each
`remote_shell` call with its action and target, and replace what was typed, the
purpose and the output (`packages/protocol/src/remote-shell-redaction.ts`). A
tool that calls the shell from its own code is hidden the same way: a Codex
code cell and the later calls that wait for its output, and Pi's code mode or
an extension tool. The bridges recognize it from the nested call, not from the
wording of the code. When several cells run at once and it is not clear which
one called the shell, all of them are hidden.

Copies remain outside that rule. The agent provider receives the arguments and
results and can keep them in its own conversation history. An agent can repeat
them in its replies or save them to a file and print that with another tool.
Never type secrets or request sensitive output.
