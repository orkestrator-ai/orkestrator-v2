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

1. On the command machine, choose a mode. Keep the machines connected over
   HTTPS while setting up the destination.
2. On a regular destination, open its own Local desktop window. Check the
   attached machines and turn off any you do not trust **before** switching
   from off to either enabled mode. This confirms the connected controllers
   that you left enabled. To confirm a new or restarted controller when
   access is already on, switch that machine off and back on here.
3. On a [portable worker](portable-worker.md#agent-shell-over-https), pairing
   with a fresh single-use code confirms the controller instead. Select the
   worker on the command desktop to set its mode. Pairing alone leaves a
   new worker off.
4. After confirmation you can also use the command desktop's machine
   selector to edit the destination policy and stop sessions. Browser,
   phone, remote-only and independently started service clients can read
   status, but their attempts to save, stop or answer a popup are refused.
   A regular headless installation without a local desktop cannot establish
   the initial trust through the gateway alone.

| Orkestrator shell | Effect |
| --- | --- |
| **No Orkestrator shell** | Refuse requests. This is the default on a fresh install and after upgrading. |
| **With approval** | Ask on the command node for each new session. One approval covers that session, including all commands entered in it. |
| **Always allow** | Skip the popup only when both machines allow it. This gives every eligible agent on the command node shell access. |

Under **Machine access**, turn off an individual peer to block it in all
three modes. The block follows its installation ID across renames. Tightening
the policy or blocking the peer ends affected sessions. Use **Active
sessions** on either endpoint to see who opened a shell, its destination,
account and start time. **Terminate** ends access to that session at once and
then stops its process. If the machine cannot confirm that the process
stopped, the row stays, says so and offers **Retry stop**.

## Use a shell

Ask an agent in an unrestricted interactive local Native Mode tab on the
command node to inspect the other machine. The agent uses the
`remote_shell` tool with these actions.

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
  cannot use this facility. Policy edits and decisions are administrator
  commands outside agent tools, public actions and workspace grants. The
  coordinator command surface refuses them, directly and through a node.
- Electron main signs each Remote access change for the backend it started.
  The private key stays in main memory. Only the public verifier goes to the
  child. The backend checks the signature on its control listener, including
  the full command, arguments and destination. It uses the existing
  [request signature and replay checks](agent-approvals.md#signed-authority)
  and refuses unsigned changes even when no verifier is installed.
  A gateway token, cookie, forged request field or batch cannot grant
  approval. Only the command machine's desktop can answer the popup.
- The command backend separately signs shell exchanges and forwarded settings
  changes. On attachment the destination checks proof of possession and
  keeps the public key in memory. Only a local opt-in or portable pairing
  can authorize it. The attachment stores a fingerprint so a destination
  restart can recognize the same signer. A gateway token and the normal
  link proof cannot substitute another signer. Detaching drops the binding.
  A command backend restart creates a new signer. Confirm it again on
  each destination, or pair the portable worker again. Keep clocks within
  five minutes of each other.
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
  a terminal cannot undo changes or recall detached jobs.
- A shell lasts at most 30 minutes. The source checks the connection epoch,
  rechecks agent access and renews the target lease every three seconds.
  Lost contact fails closed after 15 seconds without renewal, with cleanup
  on the next sweep. Neither approvals nor sessions resume after a restart.
  Switching tabs or closing Settings leaves backend supervision running.
- Ending a session closes access first, then stops the process and checks that
  it is gone. In a container, that covers every process the shell started,
  including one still launching. The backend tries three times, then keeps
  the row as unconfirmed and keeps retrying on its sweep. The audit records
  `process stopped` or `stop unconfirmed`, never success it did not see.
- Each backend allows up to 12 sessions including pending requests. A tab can
  make 20 requests a minute. A write accepts up to 8 KiB. A read drains up to
  16,384 UTF-16 code units. If unread output exceeds 131,072 units the
  backend ends the session and names that limit as the reason.
- The SQLite `remote-shell-audit` store keeps, per machine, the last 400 events
  about access that was granted or changed and, separately, the last 100
  refused attempts, so refusals cannot push out the history of real sessions.
  An event has the time, source, target, agent, outcome, scope (`machine` or
  `container:<id>`) and a short reference shared by the events of one session.
  Repeats of one refused attempt within a minute fold into one event
  with a count. A policy change that loosens access is refused when it cannot
  be recorded.
- The shell service keeps purpose and terminal data in memory only. It bypasses
  terminal history and disables shell history. Orkestrator's transcript, its
  saved previews and its tool details show each `remote_shell` call with its
  action and target, and replace what was typed, the purpose and the output
  (`packages/protocol/src/remote-shell-redaction.ts`). Two copies remain
  outside that rule: the agent provider receives the arguments and
  results and can keep them in its own conversation history, and an agent can
  repeat them in its replies. Never type secrets or request sensitive output.
