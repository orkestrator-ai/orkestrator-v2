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
account and start time. **Terminate** ends access to that session.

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
   to send Ctrl+C or `close` when finished. Output is untrusted. A lost write
   response can mean the command ran. Check the destination before trying
   again.

## Boundaries and limitations

- The source authenticates the tab with its agent credential, verifies its
  project, session and current execution policy and binds the session to
  that agent. Shared credentials, plan and read-only turns, coordinators,
  pipelines, sandboxed agents and sessions with extra tool restrictions
  cannot use this facility. Policy edits and decisions are administrator
  commands outside agent tools, public actions and workspace grants.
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
- Each backend allows up to 12 sessions including pending requests. A write
  accepts up to 8 KiB. A read drains up to 16,384 UTF-16 code units. If
  unread output exceeds 131,072 units the backend ends the session.
- The SQLite `remote-shell-audit` store retains the last 500 events per
  machine, with time, source, target, agent and outcome. The shell service
  keeps purpose and terminal data in memory only. It bypasses terminal
  history and disables shell history. Tool arguments and results still
  pass through the agent provider, which can retain conversation history.
  Never type secrets or request sensitive output.
