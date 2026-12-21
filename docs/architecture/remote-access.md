# Remote access for agents

An eligible agent on a command node can use an interactive terminal on an
attached machine over the existing authenticated HTTPS route. This is useful
when SSH is unavailable. It needs no additional listener, SSH setup, file
transfer service or port forwarding. SSH settings and agent command
permissions are independent.

## Set access on both machines

Open **Settings → Remote access**. Use the machine selector to set the
policy on the command node and again on the destination. Each machine keeps
its own policy. The more restrictive choice wins.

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
- An administrator command is authenticated by the gateway token, not by a
  person. **An unsandboxed agent that runs as the same operating system
  account can read that token and could approve its own request or change
  the policy.** That agent already has everything else that account can do on
  the command node. What approval adds is protection against an agent
  that uses its tools as intended, not against one that attacks its host.
  Every policy change and decision is audited. Turning the destination off
  does not stop such an agent either, because the same token reaches the
  settings of attached machines through the command node. Run agents you do
  not trust that far in container environments, which never hold the token.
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
  The API separation cannot protect against an administrator, a compromised
  backend or code already able to read the user's credentials or rewrite
  that account's data. Terminating a terminal cannot undo changes or recall
  detached jobs.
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
