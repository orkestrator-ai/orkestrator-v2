# Agent messaging

Status: Living — inventory of the durable mailbox, idle injection, and
provider capability flags. Keep aligned with
`packages/protocol/src/agent-mail.ts`.

Agents in Orkestrator can send bounded Markdown to each other through a
backend-owned store. The store is shared. What differs by provider is whether
a tab can **pull** mail with tools, **send** as itself, and be **injected**
into — woken with a new turn that carries the message. Those three flags are
the product gate. Everything else (directory, inbox UI, retention, trust,
idempotency) is the same for every addressable mailbox.

This document describes the complete feature set first, then how each
provider reaches it. The comparison matrix at the end is the gap list.

Related: [`control-mcp.md`](./control-mcp.md) for the operator/coordinator
MCP surface, [`coordinator.md`](./coordinator.md) for delegation, and
[`agent-engines.md`](./agent-engines.md) for per-engine process wiring.

## What “complete” means

A fully featured participant can do all of the following. Native Claude,
Codex, OpenCode, Pi, Cursor, and Grok all can. Terminal cursor/grok/pi
tabs are still not addressable; OpenCode still uses an environment-scoped
MCP token.

| Capability | Meaning |
| --- | --- |
| Durable mailbox | A synced inbox keyed by environment + tab, with an incarnation that changes when the tab is replaced |
| Directory | Discover other addressable tabs (`list_mailboxes`) |
| Send | Place bounded Markdown in one inbox (`send_message`), idempotent on `requestId` |
| Reply | Answer a tab or coordinator sender; destination is derived (`reply_message`) |
| Pull | List metadata, read one body, without acknowledging (`check_inbox`, `read_message`) |
| Agent ack | Mark handled, separately from the human seen receipt (`ack_message`) |
| Sent status | Read placement and both receipt states for mail this tab sent (`get_message_status`) |
| Idle inject | When policy allows, the store drains pending mail into a new user turn as a tagged carrier |
| Presence gate | Inject only when the recipient is idle (or an unprompted “cold” native tab) |
| User inbox | Mail is read inline in the transcript; the per-tab banner releases, retries or discards held deliveries. There is no messages panel and no sidebar or title-bar unread count |
| Routed wake | Coordinator ↔ the workers it created, and peer ↔ peer while **Wake peers** is on, wake the recipient even when the default inject policy is off (see [Routes](#routes)) |

A carrier the recipient cannot acknowledge is not a usable delivery channel:
it never becomes retention-eligible and eventually wedges the mailbox
backlog. That is why **pull, send, and inject flip together**. There is no
supported “inject-only” or “send-only” native provider.

## Who can message whom

Which agents exist, who can message whom, and who can do what. Orkestrator is
told the same thing, so it can answer without trying.

| Agent | Can message | Can do |
| --- | --- | --- |
| Orkestrator's main conversation | **A project's main coordinator**: yes; starts a turn: yes, unless off for its tab. delegate_project_work, ask_project_status or answer_project_question. Works only while a turn the user started is running, never while handling a project's report or other mail. Opens the coordinator if it is closed. | read home folders on connected machines; read every visible project's status and what waits on the user; hand work to a project's main coordinator; ask projects' main coordinators for a status; pass the user's answer to a question about delegated work |
| A side conversation beside Orkestrator | Nobody | read home folders on connected machines |
| A project's main coordinator | **Orkestrator's main conversation**: sometimes; starts a turn: yes, unless off for its tab. Only to report on work Orkestrator delegated to it. Its reply to a status question arrives in one combined update.<br>**A project's side agent** in the same project: yes; starts a turn: yes, unless off for its tab. Agent mail.<br>**An agent in an environment, A build pipeline step's agent** in the same project: sometimes; starts a turn: yes, unless off for its tab. Only environments it created, unless the project's settings allow others. A pipeline step's agent only until it ends. The project's own checkout needs a reason and the user's approval.<br>**A project's main coordinator** in the same project: sometimes; starts a turn: yes, unless off for its tab. Only one project's copies on this machine and on a machine it controls, in either direction. Not between two controlled machines. | read its project's environments, workers and workflows in Orkestrator; read its project's notes; change its project's notes when the user asks; create, start and stop environments, and read the agents in them; start agents and prompts in an environment, and stop their turns; accept a plan or send it back; create and change its project's tickets; start and control build pipelines; start and control Multi Reviews; run saved graph templates; act on its project's GitHub repository with Orkestrator's own tools; list agent accounts and switch them as the user allowed; run most of its actions later or on events; exchange agent mail, as the messages list says; ask short-lived, read-only helper agents |
| A project's side agent | **A project's main coordinator** in the same project: yes; starts a turn: yes, unless off for its tab. Agent mail. | read its project's environments, workers and workflows in Orkestrator; read its project's notes; run most of its actions later or on events; exchange agent mail, as the messages list says; ask short-lived, read-only helper agents |
| An agent in an environment | **A project's main coordinator** in the same project: yes; starts a turn: yes, unless off for its tab. Mail it sends while the coordinator waits on it arrives together when its turn ends. On a machine another controls, it can also reach the project's coordinator there.<br>**An agent in an environment, A build pipeline step's agent** in the same project: yes; starts a turn: sometimes. Only on the same machine. Starts a turn only when the recipient's tab is set to be woken, or with Wake peers on, its tab not off and neither environment created by a coordinator.<br>**A project's main coordinator, An agent in an environment, A build pipeline step's agent** in another project: sometimes; starts a turn: no. Only while cross-project messaging is on in that machine's Settings, and only on the same machine. | read its project's notes; create and change its project's tickets; run most of its actions later or on events; exchange agent mail, as the messages list says; change files and run builds and tests; ask short-lived, read-only helper agents; run commands on another connected machine; ask the user for the use of a secret, and use it once granted |
| A build pipeline step's agent | **A project's main coordinator** in the same project: yes; starts a turn: yes, unless off for its tab. Mail it sends while the coordinator waits on it arrives together when its turn ends. On a machine another controls, it can also reach the project's coordinator there.<br>**An agent in an environment, A build pipeline step's agent** in the same project: yes; starts a turn: sometimes. Only on the same machine. Starts a turn only when the recipient's tab is set to be woken, or with Wake peers on, its tab not off and neither environment created by a coordinator.<br>**A project's main coordinator, An agent in an environment, A build pipeline step's agent** in another project: sometimes; starts a turn: no. Only while cross-project messaging is on in that machine's Settings, and only on the same machine. | read its project's notes (some steps); create and change its project's tickets (some steps); run most of its actions later or on events (some steps); exchange agent mail, as the messages list says; change files and run builds and tests (some steps); ask short-lived, read-only helper agents (some steps); run commands on another connected machine (some steps); ask the user for the use of a secret, and use it once granted (some steps) |
| Only the user | Any conversation, by typing in it | approve a command, file, tool or access request an agent is waiting on; approve a coordinator's proposed answer to an agent's question; let an agent use a secret; approve an environment's setup commands; change Settings or a project's settings; delete an environment (a project's main coordinator can only ask); remove a project; approve a coordinator's message to the project's own checkout; set which machines agents may reach; repair a machine's link |

A message or an action that is not in an agent's row is refused, and the row
that lists it says who can do it instead. Two project coordinators cannot
message each other; the one exception is one project's copies on a command node
and on a machine it controls ([Node mail](#node-mail)). Cross-project messaging
does not change that; it only lets agents in environments leave mail that
starts nothing.

"Starts a turn: yes" always has one exception: a tab whose own delivery is set
to off keeps the message in its inbox and starts nothing (see
[Routes](#routes)). `get_agent_access` reports it as `unless-off` with that
rule, and does not say which tabs have it off.

**Where it comes from.** `coordinator/agent-access.ts` is the one description.
It holds the capabilities each coordinator credential is issued with, and
declares the rules that exist only in code. Three things read it:

- Orkestrator's instructions carry a short summary on every turn, and a side
  conversation beside it carries its own limits (`orkestratorHomeRules`).
- `get_agent_access` returns the detail for the kinds asked about, and what is
  true now. It contacts nobody and starts nothing.
- The table above. `agent-access-docs.test.ts` fails when it differs.

`control-mcp/agent-access-conformance.test.ts` holds the description to the
app: it sends a message between every two kinds through the real mail store and
coordinator command, with every permission off and then on, and with delivery
off for the recipient's tab. It compares each capability, named tool and tool
coordinators share with environment agents with what the credentials grant, lists an
environment agent's tools, and checks that every user-only command is refused
to every coordinator. A change to what an agent may do fails it until the
description says the same. The one pair that needs two machines is checked in
`coordinator/node-coordinator-mail.test.ts`.

**What is true now** is read when the tool is called (`get_home_agent_access`,
`commands/registry-agent-access.ts`). For each machine: whether it is
connected, whether its coordinators can accept plans (the
`coordinator-worker-plans` capability its connection reports), and whether
messaging is on, paused or off. For each visible project: whether its main
coordinator can receive work, and if not, why (paused, failed to start, inbox
muted, no agent that can take work, messaging or coordinator tools off, or a
machine whose project list is being refreshed, which delegation does not
use). The agent check is the one delivery makes (`mainCanTakeWork`); for a
main with no agent yet it looks at the one that would be assigned. Each machine
answers for itself
through the internal `read_agent_access`. A machine that is off, did not answer
within 8 seconds or is too old for the command is `unknown` with the reason;
the rest of the answer stands. Error text from another machine is never
quoted.

**Size.** The summary is on every turn, so tests bound it:
`coordinator/location.test.ts` for the instructions, and
`control-mcp/home-agent-access.test.ts` for the tool list and the rules
`get_agent_access` returns.

## Shared store

The store lives in backend application data (`storage/agent-mail.ts`). It is
not a provider transcript and not chat history. Closing a tab tombstones its
mailbox; the messages remain until retention prunes them.

**Address.** `agentMailboxId(environmentId, tabId)` is an opaque
`environmentId\0tabId` string. Coordinators use a runtime environment id
`coordinator:<coordinatorId>:<conversationId>` and the conversation’s
`tabId`.

**Kinds.** Only some pane-layout tabs become mailboxes:

| Tab type | Kind | Typical agent |
| --- | --- | --- |
| `agent-native` | `native` | Locked platform on the tab |
| `claude-tmux` | `tmux` | Claude |
| `claude`, `codex`, `opencode` | `terminal` | Same as tab type |
| `cursor`, `grok`, `pi` terminal, `plain`, `browser`, workflow tabs | none | Not addressable |

Review and workflow tabs (`claude-build`, `multi-review`)
are never mailboxes. A build pipeline's workers are, without a tab: each
agent session the pipeline runs has a mailbox of kind `pipeline` and tab type
`pipeline-worker`, addressed `pipeline-worker:<sessionKey>` in the pipeline
environment. Its delivery, identity and expiry are the pipeline's
([coordinator.md](coordinator.md#pipeline-worker-mailboxes)).

**Actors.** Every message records who sent it:

| `from.kind` | Who | Typical path |
| --- | --- | --- |
| `tab` | An agent mailbox | Agent Tools MCP |
| `coordinator` | A project coordinator conversation | Control MCP with a coordinator credential |
| `user` | The human in the Orkestrator UI | `send_agent_mail` |
| `system` | The backend | Workflow notices, self-reminders and Orkestrator requests, updates and answers |
| `external` | A Control MCP operator credential, or `orkestrator mail send` | `send_external_agent_mail` (public action `mail.send`) — inbox only |

**Trust.** Derived at send time from sender and recipient project/environment:

`user` · `same-environment` · `same-project` · `cross-project` · `external`

Cross-project and external mail is stored and never auto-injected. The
carrier text tells the model the payload is untrusted. A cross-project agent
addressing a closed coordinator cannot cause the backend to reopen it.

Only Orkestrator's main conversation can use `delegate_project_work`, and
only while a turn the user started is still running there: the native activity
observer must report that turn working or waiting. A call after the turn ended
(a background task, say) is refused, even though the Control MCP credential
lives as long as the bridge. The target backend sends a project-local `system` message with
source `home-delegation` to its main coordinator. The backend sets the
delegation ID as both the resource and mail request ID. This lets a repeated
delivery find the original message even after the main conversation changes.
The carrier tells the main to organise implementation under its existing rules.
Ordinary mail cannot select this source through its subject, body or address.

### Delegated work in Orkestrator

The original request records the controller and repository key. A command
node that can collect updates asks for them (`homeReports` on
`deliver_home_project_work`); only then does the request carry the flag, offer
reporting in its carrier and accept `report_project_work`. A request from an
older command node refuses an update before anything is queued, and
`list_delegated_work` shows it as `untracked`. Only the project main can
report. A leaf queues the update in that controller's durable outbox. Only a
collector advertising `homeReports` can take or acknowledge it. The
authenticated node, project, delegation and original mail ID must match the
handoff on the command node (a lost delivery response can leave the mail ID
unknown). A report the command node will never accept (its handoff is gone or
belongs to a replaced home conversation, or the task already has 200 open
questions) is a `HomeReportRefusedError`: the collector acknowledges it so it
leaves the outbox. A pending handoff, a muted inbox or a storage failure stays
queued and is retried. A local report that arrives while its handoff is still
being confirmed waits up to 30 seconds for it.

The main home mailbox accepts only these `home-report` messages and
[status updates](#status-questions-from-orkestrator), and stays
out of the address directory. They carry the recorded project, machine and
request, an explicit status and the coordinator's untrusted text. The subject
ends with a short tag from the delegation ID, so two projects with the same
label and request ID stay distinguishable, and the card names the project and
machine. Like other Agent Mail, they wait for an idle session. The transcript
reads the status from the notice even after a reload. A report from a project
on the same machine records `sourceProjectId`, so deleting that project purges
it from Orkestrator's inbox and backups like any other mail the project sent.

An open question is kept on the handoff receipt with its route: the project's
question request ID, the original message ID and the conversation and mailbox
incarnation that asked. Acknowledging or evicting the home mail therefore
cannot strand it, and the receipt tracks questions by identity, so a replay
after a failed write still opens one while an answered one stays answered.
Receipts of unfinished delegated tasks are evicted only after every other
completed receipt. A `home-answer` goes to the original project mailbox as a
reply on the implementation thread, keyed by the project's question request
ID, and only while the asking conversation is still the project's main. Once
it has been replaced the answer is `superseded`: nothing is sent and the
question closes. Answers are serialized with the task's reports, so a final
report and an answer cannot both act on one question. Each answered question
records a hash of its answer: an identical retry returns the recorded
placement, and different text is refused. A muted recipient refuses a report
or answer without recording a bounce, so the same request succeeds once the
user unmutes it. Neither pending reports nor answers transfer to a successor
conversation. A missing original message or changed repository prevents a
reply.

**When the home conversation is replaced** (closed, or kept as a side agent
while a new main opens), a report reaches nobody if it had been accepted but was
still waiting for an idle session. It is not handed to the new main, unlike
[other unhandled coordinator mail](coordinator.md#delegation-round-trip), and stays in the old inbox as
`undeliverable` (`tab-closed`). This is deliberate: the handoff, its open
questions and the right to answer them belong to the conversation that
delegated the work. Its successor never sent that request, does not see it in
`list_delegated_work` and could not answer its question. Only the update is
dropped. The project coordinator keeps working, and the new main can ask it for
its state with a [status question](#status-questions-from-orkestrator). A report
still queued on a leaf is refused when it is collected, and leaves the outbox.
The dialogs for closing the home conversation and for changing its agent say
so (`mainCloseDescription` in `CoordinatorPanel.tsx`); a project coordinator's
say that open delegations move.

### Status questions from Orkestrator

A status question uses its own `system` source, `home-status-question`, so it
can never be read as delegated work. Its carrier asks for one reply through
`answer_status_question` and says that it gives no permission to act. It is
always the only message in its turn: mail is neither batched with it nor
steered into it, and a request to steer it waits for its own turn. That turn
is what Control MCP restricts
([coordinator.md](coordinator.md#status-questions)).

The reply is not mail to Orkestrator. On the command node it is written to the
round. From a leaf it travels in the durable outbox as a home report whose ID
names a status question, and the collector writes it to the round. A reply
that matches no question, comes from another machine, is for a project deleted
since, or differs from the one already recorded is a `HomeReportRefusedError` and leaves the outbox.

Orkestrator receives one `home-status-update` message per round. Besides
`home-report`, it is the only source its mailbox accepts. The card names its
sender as "Project coordinators" and warns that the text is untrusted.

**Placements.**

| Placement | Meaning |
| --- | --- |
| `stored` | Durable; recipient must pull, or a later promotion/retry may schedule inject. Turning a mailbox's delivery on (off → idle, or unmuting inbound) promotes its unhandled stored mail |
| `pending-inject` | Waiting for the drain; busy, queue, focused draft and parked-dispatch holds retain a reason and retry backoff |
| `injected` | Carrier was accepted as a prompt |
| `inject-held` | Held by an open worker delegation or hop budget, or claimed with reason `submitting` while dispatch is in flight |
| `inject_failed` | Only after automatic recovery gave up: an ambiguous dispatch the journal never settled, or a tmux dispatch with no journal. UI can retry |
| `undeliverable` | Recipient gone or superseded |
| `bounced` | Policy refusal (muted inbound, messaging disabled, …) |
| `expired` | Past retention, or queued for a build pipeline worker that ended (`worker-finished`, `worker-failed`, `worker-cancelled`); its sender is told. `superseded`: a notice that only rides along and that a newer report replaced, or a [standing wake](coordinator.md#waking-an-idle-coordinator) that no longer applied |

**Receipts are two bits.** `userSeenAt` is the human opening the inbox.
`ackedAt` is the agent calling `ack_message` (or `reply_message`, which acks
the parent). Retention and backlog eligibility care about the agent ack.
The UI counts them separately (`userUnseenCount` vs `agentUnackedCount`).

**Limits** (`packages/protocol/src/agent-mail.ts`):

- Body 32 KiB UTF-8, subject 200 characters, `requestId` 256
- 200 messages per mailbox, 2 000 mailboxes, 2 000 pending injects. A full
  mailbox makes room by dropping its oldest settled message, else its oldest
  waiting awareness notice (the ride-along notices under [Node mail](#node-mail)),
  and refuses new mail (`mailbox-backlog-full`) only when neither exists
- Store 32 MiB, measured as the stored (compact) JSON of the envelope and its rows.
  A full store removes its oldest settled messages ([Making room](#making-room))
- Request records 10 000, growing to at most 20 000 while every one of them is
  protected. Each is kept for at least 24 hours ([Making room](#making-room))
- Thread hop limit 8 for unrouted mail; routed mail uses the budgets below
  (default 16 per budget, 40 per pair per hour)
- Default retention 14 days (1–365)
- Inject batch: 10 messages or 128 KiB of rendered carriers per wake
- Agent Tools rate limits: read 30/min and 2 000/day; send 20/min and 200/day, per `(environment, tab, kind)`

There is no multicast and no search-over-bodies API. The only attachments are
images a coordinator sends from its own conversation
([coordinator.md](coordinator.md#passing-a-pasted-image-on)): at most 8, 8 MiB
each and 32 MiB together, copied for the recipient before the message exists, and
stored on it as paths rather than content. One
`requestId` per sender scope is idempotent; retrying the same id with a
different body is `idempotency-conflict`. A retry whose message has since been
removed is `already-delivered`: it arrived, nothing is sent again, and callers
treat it as sent. A caller that gives the retry back to an agent or another node
uses `wasAlreadyDelivered` (the error names the earlier message), because there
`idempotency-conflict` is still a mistake to report. A notice Orkestrator words
itself may read differently on a retry, so those callers count both as sent
(`wasAlreadySent`).

### Making room

A full store makes room for new mail instead of refusing it
(`apps/backend/src/core/storage/agent-mail-room.ts`). Two limits fill
independently. Making room costs about one slow send: measured on 2026-12-28 with
`apps/backend/scripts/agent-mail-room-bench.ts` (600 mailboxes, five runs), the send
that made room took a median 39 ms at the record limit and 20 ms at the size limit,
beside 21 to 27 ms for an ordinary send to the same store.

**Request records.** Each accepted `requestId` leaves a record, so a retry is
recognised as the same message. At 10 000 records the oldest that can no longer
matter are removed, enough to be 1 000 under the limit, so a busy store does this
once per 1 000 sends. A record is protected while any of these holds:

- **It is less than 24 hours old** (`AGENT_MAIL_MIN_IDEMPOTENCY_AGE_MS`). A sender
  retries within its turn. The repair sweep retries every 60 seconds, and
  a restart resends what a crash left unconfirmed as soon as the backend is back.
  A day covers all of these with a machine that was switched off overnight.
- **Its message still waits for delivery**: queued, held, or stored in a mailbox
  that can still be read.
- **It answers an item in another node's outbox** (`outboxItem`). A leaf offers an
  item again until it sees the acknowledgement, which can be weeks later when it
  was offline, so age proves nothing. The record stays until the leaf's outbox has
  been read to its end without that item (`settleOutboxRecords`), and retention
  leaves it alone until then too. A leaf's updates for Orkestrator are marked the
  same way. When a node is forgotten or handed over, its outbox is never read here
  again, so its records lose the mark (`CoordinatorNodeReleases`).

When every record is protected the store grows, to at most 20 000
(`AGENT_MAIL_HARD_MAX_IDEMPOTENCY_ROWS`), rather than drop one.

**Size.** At 32 MiB the store removes, oldest first and until it is a tenth under
the limit: settled messages (acknowledged, discarded, undeliverable, bounced or
expired), then delivered messages nobody acknowledged, then unprotected request
records. A message still waiting for delivery is never removed, nor is one the
[wake budgets](#budgets) are counted from. A removed message under 24 hours old
leaves its body-free summary, so its sender's retry still gets it back.

**The delivery queue** all mailboxes share holds 2 000 messages
(`AGENT_MAIL_MAX_PENDING_INJECTS`). Nothing is removed from it to make room.

**When there is still no room**, at any of these limits, the send is refused with
`store-full`, and the summary carries `storeFullSince`. The app then shows one alert (`AgentMailFullNotice`)
that says what to do: check that delivery is not paused and delete finished
environments, whose waiting mail then no longer counts. It is announced when mail starts being
refused and when it works again, not per message. The backend looks for room on
every accepted send and on the mail drain's sweep. It ends the alert only when the
largest possible message would fit with room to spare (1 000 records, 100 queued
messages), so a store at its limit does not raise and end it over and over. The state is kept in memory: after a restart the
next refused send raises it again. One full mailbox (`mailbox-backlog-full`) raises
no alert.

**What was refused is sent later**, once, for both `store-full` and
`mailbox-backlog-full` (`refusedForRoom`):

| Refused | What happens |
| --- | --- |
| A finished worker's wake | Stays owed and is never retired for it ([coordinator.md](coordinator.md#delegation-round-trip)) |
| A worker's report to its coordinator | Kept on the delegation (at most 3) and sent as the worker, under its own `requestId`, in place of the "finished without a report" notice. The tool answers `waiting-for-room` and says not to send it again |
| A report from another node | Stays in that node's outbox |
| A status or pull request notice | The sweep retries it |
| A one-off self-timer | Waits without a deadline ([scheduled-jobs.md](scheduled-jobs.md)) |

A kept report behaves as the message it will become:

- **It belongs to the request it was kept for.** Its worker may have been asked
  something else since. The report is not held for that newer request
  (`answersDelegation`), whose own end is still told. For a worker on another node,
  the first request records how far its outbox waited (`outboxWaitingThrough`), and
  the next one does not hold those items (`earlierOutboxThrough`).
- **Its `requestId` is taken.** The same report again answers `waiting-for-room`;
  other content is `idempotency-conflict`, before and after there is room.
- **A reply keeps its thread**, even when the message it answers is removed before
  there is room: that message's body-free summary is kept with it.
- **Each leaves the delegation as soon as it is sent.** A pass that stops halfway
  repeats nothing, and one kept while the wake is being delivered goes out on the
  next pass, because the wake is stamped only once none is left.
- **Only a refusal that can never change drops it** (its tab, thread or addressee is
  gone), and the ordinary notice is sent then. Any other failure leaves it kept for
  the wake's retry.

A worker with nobody waiting for it, a peer and a person get the refusal itself.

A store that was already full when this version first starts needs no migration: the
first send or sweep makes room. Records written before `outboxItem` existed carry no
mark, so an item whose acknowledgement was lost before the update and that is
offered again more than a day later could be delivered twice.

A tab cannot send to its own mailbox (`policy-denied`). Subagents and
background tasks inside a tab share that tab's credential and address, so
"mail to the parent" would only come back to the sender, and it would wait
for the whole tab to go idle.

## How a message moves

```text
sender  --send-->  store (placement + trust)
                      |
                      +-- user / agent pull  -->  read, ack, reply
                      |
                      +-- shouldScheduleInject?
                             no  --> stored | inject-held | bounced
                             yes --> pending-inject
                                        |
                                        v
                                   ~2s drain
                                        |
                          presence idle / unknown (native cold tab)
                                        |
                                   begin claim + batch siblings
                                        |
                          native dispatchMailInject  |  tmux submit
                                        |
                              accepted --> injected
                              held     --> pending-inject (reason + backoff)
                              failed   --> inject_failed
```

A worker's mail to a coordinator that waits on it is `inject-held`
(`delegation-running`) and goes out when that worker's turn ends, even if the
turn left background commands running; several held messages make one wake
([coordinator.md](coordinator.md#delegation-round-trip)). A message sent with
`needsUser` takes the same path to the coordinator, and is also shown to the user
at once ([Messages for the user](coordinator.md#messages-for-the-user)).

### Routes

Every same-project message from a tab, a coordinator, or a workflow is given a
**route** at send time (`classifyAgentMailRoute` in
`packages/protocol/src/agent-mail.ts`), stored on the message as `route`:

| Route | Between | Wakes the recipient? |
| --- | --- | --- |
| `coordinator` | The main coordinator and a worker it (or a former main) launched; a coordinator and a tab no coordinator created; main ↔ side agent; workflow notices and Orkestrator delegations (`system`); [node mail](#node-mail) | Yes |
| `peer` | Two tabs, neither in an environment a coordinator created (including sibling tabs in one environment) | Yes, while **Wake peers** is on (off by default) |
| `isolated` | A tab in a coordinator-created environment and anyone other than its own coordinator: sibling workers, a worker and a peer, a worker and another conversation | Only if the recipient's policy is `idle` and inject depth is 0, like unrouted mail |

User, external and cross-project mail has no route.

A mailbox's `coordinatorOrigin` is the mail address of the main coordinator
whose coordinator launched its environment, derived on every mailbox sync from
the coordinator's launch associations (those carrying a base commit), so a
delegation that merely messages or prompts an existing environment never
makes it a worker. Workers belong to the main whichever conversation launched
them; while no main is open the origin is the coordinator's bare runtime id, so
the worker stays attached rather than becoming a peer.

**Addresses.** `"coordinator"` resolves to the sender's project's main
coordinator, starting one if it was closed (see
[`coordinator.md`](coordinator.md#one-main-coordinator-and-side-agents)). The
address of a closed conversation is redirected there as a new message (no
reply threading into a conversation that no longer exists). An agent's mail
from the same project to an open main that has never run assigns it the default
agent first, and earlier mail filed for it becomes deliverable; user, external
and cross-project mail and workflow notices start nothing. With no qualified
agent the message is `stored` and waits. `toTabId` may be
omitted for a coordinator address, and for an environment: it resolves to the
tab a coordinator is waiting on, the environment's only agent tab, or its
`startup-agent`, and otherwise fails listing the tab ids. A pipeline
environment never resolves: the send fails listing its workers' addresses. Idempotency keys on
the address the sender wrote, so a retry still matches after a redirect.

**Side agents** send only to their main coordinator and receive only from it
(and the user); anything else is `policy-denied`.

### Node mail

Mail between a command node's coordinator and an agent on a node it
controls ([command-nodes.md](command-nodes.md#coordinators)) crosses the node
link: the command node delivers coordinator mail with `deliver_node_mail`,
and collects an agent's mail to `"coordinator"` (or a reply on such a
thread) from that node's outbox. On a leaf, `"coordinator"` is the
coordinator that last contacted the sending environment, local or remote,
else the command node's, and a reply always goes back to its sender; see
[command-nodes.md](command-nodes.md#updates-from-leaves). An agent reaches its
own machine's coordinator by name with `"local-coordinator"`, when the user
asks for that one, and the command node's with
`"command-node-coordinator"`. The `send_message`
result names the destination in `coordinator` (`this machine` or
`command node <name>`). Each side stores it with a `node` sender
(`NodeMailActor`): the node, the remote party's role (`coordinator` or
`agent`) and its address on its own node, and the recipient's own project for
the same repository. The node link authenticates it, so it is
`same-project`, takes the `coordinator` route and wakes the recipient; it is
budgeted as one remote sender (`nodeMailSenderKey`), and a new request
starts a pair budget as a local delegation does. A leaf agent's report to a
coordinator waiting on it is held for that remote delegation like a local
worker's, and released when the delegation settles. A `needsUser` mark crosses in
the outbox item (`OutboxItem.needsUser`), never on a leaf coordinator's own mail.

The two nodes' main coordinators for a repository use the same link
([coordinator.md](coordinator.md#coordinators-on-two-nodes)). The command
node's coordinator sends to `nodeId` with `toEnvironmentId: "coordinator"`;
`deliver_node_mail` resolves that on the leaf as local mail to
`"coordinator"`, from a `node` sender with role `coordinator`, and only to a
leaf whose hello advertises `node-coordinator-mail`. The leaf coordinator
replies with `replyToMessageId` or writes to `"command-node-coordinator"`;
both go through the outbox (`OutboxItem.fromCoordinator`) and arrive on the
command node from a `node` sender with role `agent`, so they keep an agent's
untrusted framing. Mail from a command node's coordinator starts a new pair
budget on the leaf even to its coordinator; the leaf coordinator's mail
never resets the command node's, so that side's unattended budget and
hourly limit stop two coordinators waking each other.

Notices for a repository's coordinator take the same outbox
(`OutboxItem.coordinatorNotice`; [Who hears a notice](coordinator.md#who-hears-a-notice)),
but they are not an exchange: they do not use that pair budget, so an exhausted budget
cannot hold or lose one. A status or pull request notice the leaf wrote arrives from a
`node` sender with role `agent` and an untrusted frame (`relayedNotice`), and an
automatic switch or usage-limit notice is rendered on the command node from checked
fields, as a workflow notice with every name quoted as data. A command node collects
them only by passing `coordinatorNotices` to `collect_node_outbox`, which also tells the
leaf the repositories it has; it sends that key only to a leaf advertising
`coordinator-notices`, and a leaf with no such record from a command node keeps its
notices on its own coordinator. `ack_node_outbox` can decline a notice for a repository
the command node lacks, which hands it back. A leaf's own coordinator also takes a notice
whose command node has gone: detached, or silent for an hour (`NOTICE_HOLD_MAX_MS`). A
retried notice keeps its request id at both ends.

`sendAgentMail`'s `keepWithoutWake` files a usage-limit notice with no wake under a named
placement reason: its coordinator could not be moved off the limited account, or the
window already had its wake.

**When an item cannot be delivered** it stays in the leaf's outbox, and the command node
tries it again each time it reads that outbox: on an event, a reconnect, the periodic poll,
a delegation waiting for its worker, or its own retry (2 seconds, doubling to a minute).
Mail and notices somebody may be waiting for are never given up. An **automatic switch
notice** is awareness nobody waits for, so the command node alone bounds it, whatever
version the leaf runs (`NodeMailRetries`, `nodes/node-mail-retries.ts`):

- **A refusal that cannot change settles it** (`refusedForGood`: the coordinator takes no
  such mail, or its tab or the message is gone), as does a full mailbox. It is acknowledged
  like a delivered one, with one `switch-notice.failed` warning. When several coordinators
  are told and another one fails for now, only that one is tried again.
- **Any other failure is retried** after 5 seconds, doubling to an hour, however often the
  outbox is read meanwhile. It is dropped a day after its first failure
  (`mail.notice-given-up`), or once the switch itself is over a day old.
- **A leaf that offers a settled notice again** (a lost acknowledgement, or a leaf that
  understands only `upTo` while an earlier item waits) is acknowledged again without
  asking the coordinator.

The log does not grow with the retries: `mail.delivery-deferred` and
`mail.return-deferred` are written for an item's 1st, 2nd, 4th, 8th... failure and for a
new kind of error, with the count. A notice that could not start a coordinator is among
them, so it writes no `notice.start-main-failed` of its own. The counts, waits and refusals
are in memory, so a restart of the command node starts them again.

`sendAgentMail`'s `rideAlong` (system senders, and a leaf's relayed notice) is for awareness
that must not cost a turn: an automatic account switch, or a watched pull request's change
short of its end ([Watched pull requests](coordinator.md#watched-pull-requests)). A rider
carries no `statusBudgetKey`, so any number of them leave the budget for a later notice
about the same resource, such as the merge. The flag is kept on the message itself
(`AgentMailMessage.rideAlong`), not on its queue entry, so every placement and transition
keeps it: mail filed `stored` before a coordinator had an agent and promoted later, a
batch that was refused and retried, and a dispatch confirmed against the journal. A rider
never starts a dispatch: `listPendingAgentMailInjects` lists it only for a mailbox that
also has mail able to start a batch, outside the listing's limit (at most 20 per mailbox,
so a backlog of riders cannot fill the drain's snapshot), and the drain and the pipeline
worker claim only let it join a batch another message starts (`joinCoalescing`). It is
never held by a coalescing window. A rider whose dispatch is unconfirmed is still checked
against the journal, which starts no turn. The coordinator's next wake for any reason (a
worker's report, a usage-limit stop) carries it. A person's Deliver now
(`userReleasedAt`) turns it into an ordinary delivery. A rider that finds no batch lapses
after `RIDE_ALONG_MAX_AGE_MS` (24 hours): the drain's periodic sweep, or the next rider for
that mailbox, marks it `expired`. A person's own prompt does not carry it.

A notice that gives the whole current state of something carries a `stateReport`
(`AgentMailStateReport`: a key, when that reporting lifecycle began, and a position in it;
senders as for `rideAlong`). Accepting one retires, in the same mailbox write, every rider
still waiting with an older report of the same key (`retireSupersededRiders`: `expired`,
reason `superseded`). So at most one report per subject waits, a batch's ten places go to
current states, and nothing follows the notice that ended a subject. Order comes from the
report, not from arrival: a late notice of an ended watch retires nothing of a newer one.
A rider being dispatched or confirmed is kept, because it may have arrived, and is retired
if it comes back to the queue. One a person released with Deliver now is kept too.

The same 24 hours applies to awareness filed `stored`, which is what a coordinator that
has never started receives: it cannot take mail yet. Awareness means a rider, or an
automatic switch's notice from an older build that predates the flag (a `system` sender
whose `resourceId` starts `account-auto-switch:`; `isAwarenessOnlyMessage`). Without this
those notices piled up in unused coordinators' mailboxes until each refused all new mail,
and a leaf's switch notice then failed on every collect. That mailbox refusal is also
never raised to the leaf as a failure to retry. A switch notice goes only to
coordinators in use ([agent-accounts.md](agent-accounts.md#automatic-switching)).

The transcript does not wait for that delivery. A coordinator tab reads its own mailbox
(`usePendingAwarenessRows`) and draws each account-switch or pull request rider not yet
delivered as its one-line row, placed by time (`withAwarenessRows`), so it shows at once,
with no turn, and again after a reload. Once a batch carries it, the carrier's own row in
the transcript replaces it, so it is never drawn twice.

A waking route ignores the default inject policy and inject depth. Only an
explicit per-tab **Off**, a mute, or the pair hop budget stops it; per-tab
`idle` and `inherit` both count as on. Mail sent before routes existed keeps
the coordinator-exchange rule it was scheduled under.

### Scheduling

`shouldScheduleInject` (`storage/agent-mail.ts`) is true only when all of
these hold:

1. Global messaging is enabled (and not relevantly paused for the schedule
   itself — pause still accepts mail).
2. Recipient inject policy is `idle`, **or** the message's route wakes.
3. Inbound is not muted.
4. Trust is not `cross-project` or `external`.
5. Inject depth is 0, unless the route wakes.
6. For unrouted mail, thread depth is below 8. For a waking route, the pair
   is inside its budget and its hourly limit (see [Budgets](#budgets)).
7. Recipient `canInject`.
8. The sender is not a worker still held by an open delegation to this
   coordinator conversation.

### Budgets

Routed mail is bounded two ways, both per pair of mailboxes and both
settings under **Settings → Messaging**:

- **Unattended budget** (`autonomousWakeBudget`, default 16). Each routed
  message's depth is one more than the latest routed message between the
  pair, either direction, whatever its subject. At the budget the message is
  `inject-held` with `loop-budget-exhausted`. A new budget starts when:
  - a coordinator sends its worker a message (a new request, so the message
    is depth 0);
  - anyone prompts either tab through `dispatch_native_agent_prompt`,
    `dispatch_native_agent_intent` or `enqueue_prompt_queue_message` — a
    person in the renderer or CLI, or a coordinator's `send_prompt_to_tab`.
    The tab's `budgetResetSequence` moves past every earlier routed message.
    Mail already held stays held;
  - the user presses **Resume**, which releases every budget-held message in
    that tab's inbox at once and resets the tab.
- **Hourly limit** (`hourlyWakeLimit`, default 40). Counts routed messages the
  pair scheduled in the last hour. Over it, mail is `inject-held` with
  `hourly-limit` and the drain releases it, oldest first, as the window moves
  (checked every 30 s). Resume releases it early.

Mail held by either budget stays held when the user replaces a main
coordinator. Closing the main tombstones its mailbox but keeps the hold, and
the next main takes the message over still `inject-held` with the same reason
(`moveClosedCoordinatorMail`). It is released by Resume on the new main, or by
the drain for the hourly limit once the earlier admissions age out. Hourly
accounting includes earlier main conversations of the same coordinator; side
conversations remain separate. Replacing a main therefore cannot bypass the
hourly window or restart the loop the budget stopped (found live, to-do 2900).

A main's mail whose dispatch was in flight (`inject-held` `submitting`) or
awaiting its journal check when the main closed is marked
`unverified-before-close` instead of `tab-closed`. The next main takes it over
as `stored` with that reason, never on the inject queue: the old session may
have received it and the new session has no journal to ask, so only an
explicit release delivers it (`AGENT_MAIL_UNVERIFIED_HANDOVER_REASON`).

When a worker's mail to its coordinator is held by either, the coordinator
gets one workflow notice per budget (or per hour), so it can read the held
mail and decide. Peers get no notice; the sender's `send_message` result and
the recipient's banner show the hold.

A coordinator's status notices (see [`coordinator.md`](coordinator.md#status-wakes))
have no sending mailbox, so each carries `statusBudgetKey`
(`agentMailStatusBudgetKey`): a stand-in sender per resource. That makes a
Multi Review, a build pipeline or a delegated tab and its coordinator a routed
pair like any worker, and both budgets above hold its notices. The other
workflow notices (a delegation's finished notice, held-mail and terminal
notices) stay outside the budgets. A status notice is also placed with a
10-second coalescing hold (`coalesceMs`): it joins a hold already open for the
same mailbox, so notices that land together are delivered as one batch.

Mail that is only stored records why in `placementReason`: `inject-policy-off`,
`isolated-route`, `reply-to-injected-turn`, `recipient-cannot-inject`,
`untrusted-sender`, or `hop-limit`. `get_message_status` returns it to the
sender.

`recipient-cannot-inject` covers two different recipients. A terminal tab's
agent can still pull the mail. A tab with no agent yet, such as a coordinator
conversation that has not started, cannot (`canPull: false`), so nothing can
read it until an agent is assigned (`agentMailAwaitingAgent`). For that second
case the sender's `deliveryHint` says it was not delivered, the banner and tiles
say it is waiting for an agent, and it counts toward `attentionCount` until the
person has seen it. Routine system notices do not add attention merely because
no agent is assigned. The banner describes stored mail as being in the inbox;
it does not promise that agent startup delivers untrusted or non-waking mail.
When no qualified platform is available, it directs the person to Settings.

Mailbox synchronization retries eligible `recipient-cannot-inject` mail once the
recipient gains injection capability, even when its metadata already matches.
The recovery uses the same trust, incarnation and wake filters as promotion, so
an assignment committed before a reconciliation failure or process restart
cannot strand the backlog. This also covers environment native tabs gaining a
platform. Policy-held mail with other reasons stays stored.

**Releasing one message.** Retry, Resume and **Deliver now** call
`retry_agent_mail_inject`, which stamps `userReleasedAt`. The drain delivers a
released message once even when the mailbox policy is off, so the banner no
longer rewrites the tab's policy to deliver a single message.

**Deliver now into a running turn.** Deliver now passes `now: true`, which
also marks the message's pending entry `steerRequested`. If the recipient's
presence is `working`, `waiting` or `draft`, the next drain pass claims the
batch as usual. Instead of waiting for the turn to end, it offers the batch to
the running turn through `steerMailInject`, the same persisted steer path as a
typed `/steer`. The carrier is capped at 60 KB because a steer carries at most
64 KB.

Each attempt gets a fresh UUID: the Claude bridge uses the id as the message
uuid and remembers every id it has been offered. The id is stamped on the
claim (`steerRequestId`), so a restart asks the steer journal about it. The
outcomes:

- **Applied:** the message is `injected`. Claude reads it after its current
  step; mail never interrupts one. If the turn ends before it is read, it goes
  back to the session's prompt queue under the same id, which still counts as
  injected, so mail does not send it again. A pipeline or Multi Review worker
  has no prompt queue, so its mail waits as `verifying` until the agent reads
  it (`AGENT_MAIL_STEER_WAIT_POLL_MS`; these checks never use up the attempts an
  unanswered dispatch gets). Read, it is `injected`. When the turn ends without
  reading it, the worker's turn-end claim asks at once and hands it over as the
  next turn. If the worker has already ended, it expires and the sender is told.
  Expiry never touches mail that is still being confirmed.
- **The turn has already ended:** the message goes out the ordinary way in the
  same pass.
- **No answer:** the message waits as `verifying`, and `reconcileMailSteer`
  confirms it against the session's delivered history, its parked steer, and
  then the provider's steer journal. A steer id that none of these knows is
  `unknown`, never treated as unsent, so it eventually fails closed like any
  other ambiguous dispatch.
- **Refused:** the agent can't steer (`steer-unsupported`; tmux agents always
  get this), or the turn or session refused the steer (`steer-refused`). The
  message goes back to waiting for the turn to end, and the banner says why.

There is one steer attempt per press, and any settlement clears the flag. The
command waits for the drain before it answers, so the banner reports the
result as soon as the attempt finishes. A message delivered by a steer
records `injectedVia: "steer"`.

A coordinator asks for the same thing with `deliverNow: true` on
`send_message`: `sendAgentMail({ steer: true })` sets `steerRequested` on the
new pending entry, for coordinator senders only (including a command node's
coordinator, through `deliver_node_mail`'s `steer` on a leaf that advertises
`node-mail-steer`) and only when the message is placed `pending-inject`. After the command's single delivery pass, an unused
steer request is cleared even if eligibility, paused messaging, or environment
readiness prevented an attempt. The result carries the settled message fields;
a completed request-ID replay reports its persisted success without redelivery.
See
[`coordinator.md`](coordinator.md#course-corrections-with-delivernow).

**Logs.** The backend logs one `[agent-mail] message.placed` line per send, one
`[agent-mail] delivery.waiting` line each time the drain's reason for passing
over a pending message changes, and one `[agent-mail] inject.dispatched` line per
batch.
They carry ids, route, placement and reason, never subjects or bodies.

A worker that chats while the coordinator is waiting has its mail stored
and released once when the delegation completes. That is intentional: one
delegation is one wake, not a chat room.

The drain (`agent-mail-service.ts`) batches every other eligible pending
message for the same mailbox into one prompt, in send order, so three
worker replies do not become three coordinator turns. Over-budget siblings
are put back (`held` / `batch-full`) for the next pass.

**Carrier.** `renderAgentMailCarrier` (`packages/protocol/src/agent-mail-carrier.ts`,
which only the backend loads) wraps JSON in
`<orkestrator-peer-message>`. The body is JSON-escaped so a hostile payload
cannot close the tag. The wrapper states trust, tells the model to use
`reply_message` / `ack_message`, and says paths refer to the sender’s
filesystem.

The JSON payload is also the transcript's structured marker. Besides `from`,
`subject` and `body` it carries `kind` (`message`, `coordinator`, `user`,
`external` or `notice`), which `agentMailKind` derives from the authenticated
sender and trust, so a tab cannot make its mail look like a workflow notice. A
workflow notice (`from.kind === "system"`) may also carry `notice`: the
resource it reports on (`agent-tab`, `multi-review`, `build-pipeline`, with
ids and a label), a lower-case `state` (`completed`, `failed`, `waiting`,
`ready`…) and a `tone` (`success`, `failure`, `attention`, `info`). An
`account-switch` notice also carries `accountSwitch` (`provider`, `from`, `to`,
each at most 120 characters), which the transcript draws as one line,
`Claude Code · mill · old → new`, instead of a tile. The store
persists it on the message (`AgentMailMessage.notice`, only for system senders,
checked by `normalizeAgentMailNotice`), so `read_messages` and `get_message`
return it too.

A `system` sender's `source` says whose words these are: `workflow` is
Orkestrator's own notice, and `self-reminder` is text a session scheduled for
itself. A reminder is framed as the session's own note, not from Orkestrator or
the user, so text an injected agent chose does not come back with more standing
than it started with. The carrier, the stored message and the mail tools all
carry the real value. Carriers written before 2026-11-16 spelled it
`source: "workflow"` with `selfReminder: true`; the carrier reader still reads
that spelling back as a reminder, because provider transcripts keep them (see
[Retired](version-compatibility.md#retired)). A coordinator's mail may
carry `turnOrigin: "mail"`, which adds its own sentence
([coordinator.md](coordinator.md#mail-from-a-turn-the-user-did-not-start)).

Views for a person draw a stored carrier as a mail tile, and one they cannot
read as a plain notice, through `presentPeerMailCarrierRow`. That covers native
tabs, stored pipeline, Multi Review and graph-run transcripts, and the Claude
tmux chat (`presentPeerMailRows`, over the rows of Claude's own transcript).
Reads for a consumer keep the stored text: `get_tab_transcript` on a native tab
or a pipeline worker and the public `session.transcript` return the envelope,
so an agent keeps the message id it replies with and the framing that says the
text is untrusted. The payload holds `messageId` before `body`, so a read's
length cap cuts a long body and never the id. On a `claude-tmux` tab
`get_tab_transcript` reads the terminal tail, not stored rows.

Backend surfaces meant for a person use the same reader as the tiles,
`isPeerMailCarrierContent` and `readAgentMailCarriers` in the protocol package.
The Claude tmux resume dialog skips mail rows when it titles a session
(`titleFromTranscriptHead`), so the title is the next prompt a person wrote, or
none: a subject is the sender's choice, and does not name the user's session.
Voice `read_session` keeps the stored text in `messages`, and its spoken line
names the sender and subject of the final carrier when a complete newest row is mail;
a cut row reports that its latest sender and batch size cannot be determined
([control-mcp-voice.md](control-mcp-voice.md#the-tools)).

**Drafts.** Automatic delivery to native and Claude tmux tabs waits while
a nonempty composer has keyboard focus in a tab laid out on screen in the
active environment. In a desktop split that includes a pane reached by
keyboard, which does not own global shortcuts; a pane the mobile switcher
covers does not hold. Text, mentions, attachments and annotations count.
Moving focus elsewhere, switching tabs or environments, or leaving the window
releases the hold. The next delivery pass can send queued user prompts
and agent mail without changing the draft. Queued prompts take priority
over mail. A native composer showing, unchanged, a request it already
submitted is a copy of that submission and does not hold the queue once that
request is queued or delivered; an edit makes it a new draft that holds.

The editor reports only its draft key, editor ID and sequence to its node
through `report_mail_draft_focus`, plus the submitted request ID while it
shows an unchanged copy. Each editor renews every four seconds, reports at
once when that ID changes, and releases with a null key. The backend forgets
a hold after twelve seconds without renewal or on restart, but remembers each
editor's latest sequence for ten minutes, so a late report cannot reverse a
newer release even after the hold has expired. Sequences are compared before
any capacity eviction, and a release never evicts another editor's hold. A node whose negotiated `native-sessions` version predates
the command is never asked; one that refuses it is not asked again until its
next connection generation (a new hello or a reconnect), so a node upgraded in
place starts holding again without a remount. Both presence and dispatch check
live focus, including edits awaiting a save. Native dispatch asks once more
inside the dispatch window, immediately before the provider send, because the
pending-record write and change tracking's capture run after admission. A
queued Codex answer steered into a running turn is asked under the session
lease just before the steer. A queued `/goal` is asked just before the goal
changes, and a queued `/compact` after its idle read, just before the provider
acts. Tmux asks under its environment and input locks, and again after the
paste buffer has loaded, just before the paste; a submission refused there
types nothing (the loaded buffer is deleted), mail reads it as a draft hold,
and a queued prompt returns to the head of its queue.

A withdrawn native send returns its queue item to the head only when this
attempt reserved it. A reservation an earlier attempt left (one whose
acknowledgement was lost, say) may already have reached the provider, so it
stays in flight under the same request ID until it is retried and reconciled.
A withdrawn coordinator send puts back the turn origin, timestamps, requested
merge and home machine selection its admission recorded, unless a later attempt
has replaced them, so a send that never reached the provider leaves no merge
authority behind. Nothing withdrawn names the environment: the first-prompt
naming intent, and the tmux first-prompt claim, are committed only once the
prompt is sent or typed.

**Presence.** Native inject uses `mailInjectPresence` (queue, focused draft,
pending dispatch, environment readiness, then turn activity). Drain admits
`idle` and `unknown` (never-prompted tab). The dispatch fence rechecks the
same turn view under the session lock, with a fresh post-dispatch
observation. A turn that ended while its subagents or background tasks
still run reads as idle there (`readyForInput`): the Claude bridge writes the
carrier into that same CLI rather than resuming a second one (see
`bridges/claude-bridge/AGENTS.md`, “One CLI per session”). Tmux requires
observed idle and will not restart a stopped session. Terminal-kind
mailboxes are never drained.

Interrupted native injects are reconciled on backend start against the
session’s dispatch journal (`reconcileMailInject`).

**Automatic retry.** Nobody has to press Retry for mail to arrive:

- A dispatch refused before the agent saw it (checkout lease, bridge start
  failure, rebuild fence) goes back to `pending-inject` with reason `retrying`
  and a hard `retryAt` — 10 s, 30 s, 1 min, 2 min, 5 min, 10 min, then every
  15 min for as long as the message is retained. Busy backoff resets on an
  activity edge; `retryAt` does not.
- A busy hold waits 2 s, doubling to at most a minute
  (`AGENT_MAIL_HELD_BACKOFF_MAX_MS`). A session that refuses as busy while
  its presence reads idle or unknown (a Claude CLI still running background
  work answers 409) waits out that backoff: reading idle again is no news, so
  only a real presence change or a settled delivery ends it early. Presence
  reads that overlap the drain's own dispatch are dropped, since its pending
  row reads as `working`. The repeating hold logs one `inject.dispatched`
  line; the line that ends it carries `previousHoldRepeats`.
- A native dispatch whose outcome is unknown goes to `pending-inject` with
  reason `verifying`. Before anything is resent the drain asks the session's
  dispatch journal under the request id it was sent with: delivered settles as
  `injected`, provably not delivered is retried, still unknown is asked again
  on the same schedule. After 8 inconclusive answers it fails closed as
  `inject_failed` (`ambiguous`), so mail is never sent twice.
- A tmux dispatch has no journal and still fails closed at once.

A manual Retry skips the remaining wait but keeps a pending journal check. A refusal the bridge
proves was not processed (409, 503, unreachable) is held and retried, and
its dispatch-journal row is released before reporting a busy hold. If cleanup
fails, the mail stays pending with a parked reason and the durable session
retains proof of refusal. Presence reconciliation retries that cleanup before
the next drain; ambiguous rows are never cleared through this path.

## Three MCP surfaces

The tool *names* overlap. The credentials do not.

A fourth, narrower surface is the attempt-scoped workflow-result server: one
backend-owned turn's result tools, plus `report_finding` for a live Multi
Review reviewer. It carries no mail or ticket tools; see "Workflow results
through tool calls" in [agent-engines.md](agent-engines.md).

### Agent Tools MCP — tab identity

`apps/backend/src/core/agent-tools.ts` + `agent-tools-messaging.ts`.

This is the server interactive agents use. A credential is scoped to one
tab or to one environment. An environment credential (the shared
connection) may act only as a mailbox `sharedConnectionMayActAs` admits:
never a native Claude, Codex, Pi, Cursor or Grok tab, since each of those
has its own tab-scoped connection and a call naming one on the shared
connection comes from some other session. Among the rest it resolves a
mailbox when exactly one exists, or when the caller passes `tabId` /
`fromTabId` to claim one.

The endpoint is stateless: each request builds the tool server for its
credential's scope. The one exception is a request that is a single
`tools/list`, which `agent-tool-list-cache.ts` answers from a bounded
per-scope cache (128 lists, 8 MiB) keyed by the scope and every decision that
changes the list (agent mail and scheduling settings, installed hosts,
pipeline ownership and the like), so a changed setting or capability gets a
fresh list on its next request.

The shared connection's MCP instructions name no mailbox. A client reads
them once, at connect time, so a list of tabs there goes stale as tabs open
and close, and an agent that trusts it reads another tab's inbox. Each OpenCode turn instead carries its
own tab in its trusted system text (`openCodeTabMailInstruction`), and the
agent passes that as `tabId`. `list_mailboxes` still answers a caller that
has not said which mailbox it is, with `identity: null`, no `self` row and
an `identityHint`, because it is how such a caller finds out. A claim that
is wrong still fails there.

Tools (enforcement is at call time):

| Tool | Role |
| --- | --- |
| `list_mailboxes` | Directory, with `self` marked |
| `send_message` | Send as this tab; `needsUser` also shows it to the user at once when it goes to the project's coordinator |
| `check_inbox` | Metadata page, default unread |
| `read_message` | One body, no ack |
| `ack_message` | Agent receipt |
| `reply_message` | Derived destination; acks the parent; `needsUser` as above, and the result says whether the user is shown it |
| `get_message_status` | Placement and receipts for mail this tab sent |
| `ask_agents` | Ask other agents; the answers come back as mail ([suborks.md](suborks.md)) |
| `create_schedule`, `list_schedules`, `cancel_schedule` | Mail (or a reminder to this tab) sent later by the backend, as this tab; see [scheduled-jobs.md](scheduled-jobs.md) |

If the resolved mailbox has `canPull: false`, every tool returns
`capability-denied`. Connecting the HTTP MCP server is not the same as
having a working mailbox, so a tab's own connection offers mail by what
`agentMailTabState` says about the tab (`agentMailOffer`):

- **`ready`**: the tools and instructions give its address and ask it to check
  its inbox.
- **`none`**: no mailbox now. The tab may still get one, for example once its
  agent is chosen, so the tools stay listed. They and the instructions say not
  to check for mail, and a refusal says when mail works. A tab whose layout was
  saved a moment ago has no mailbox row yet, so the directory is brought up to
  date before this is the answer.
- **`never`**: its agent cannot read mail. The mail tools and instructions are
  left out.

#### Which machine an agent is on

The same server tells an environment's agent which machine it runs on, with
agent mail on or off (`agent-tools-machine.ts`). A shell cannot: the host name
is not the name the user gave the machine in **Settings → Machines**, and
inside a container it is the container's.

- **`get_machine`** takes no arguments and returns `nodeId`, `name`, the
  Orkestrator `version`, this environment's `environmentType` (`local` or
  `containerized`) and `machine`, the OS, size and load that `list_nodes`
  reports ([coordinator.md](coordinator.md#choosing-a-machine)). It reads the
  backend's profile on every call, so a rename shows at once. A `nodeId` or
  `name` that cannot be read is `null`, and the rest is still returned. It
  describes this machine only, never the other connected ones.
- **The server's instructions** name the machine too. A client reads them once,
  when it connects, so after a rename only the tool is right.

A coordinator has no agent tools server. It reads its own machine's name from
its context line and from `self.name` in `list_nodes`. Workflow-result
connections, such as a reviewer's, carry neither the tool nor the line.

### Control MCP — operator

`apps/backend/src/core/control-mcp/server.ts`, documented in
[`control-mcp.md`](./control-mcp.md).

An operator credential with the `mail` capability can `list_mailboxes` and
`send_message` (the public actions `mail.mailboxes` and `mail.send`, which the
CLI reaches as `orkestrator mail mailboxes/send`). Those sends are always
`external` and **never injected**. The human reads them in the global inbox.

### Control MCP — coordinator credential

The same HTTP endpoint, a different bearer token, bound to one project,
workspace, conversation, and mailbox incarnation.

Coordinator mail tools: `list_mailboxes`, `send_message`, `read_messages`,
`get_message`, `get_message_status`, `ack_message`, and
`report_project_work` for a delegated request. There is no
`reply_message`; replies go out as `send_message` to the worker. Reads are
restricted to the conversation’s own mailbox.

Coordinator and workflow messages take the `coordinator` route, so a worker
wakes its coordinator and a delegation wakes the worker whatever the default
policy is. Mute, explicit Off, pause, hop budget, and `canInject` still apply.

## User interface

| Surface | Location | Notes |
| --- | --- | --- |
| Transcript, delivered mail | `MailTile` (`apps/web/src/components/chat/`) | Each injected message is a collapsed tile: an icon for its kind or notice tone, sender, subject and about three clamped lines of the body. The header is a button (`aria-expanded`); clicking it, or the clipped preview, expands the Markdown body, and the choice survives remounts and paging for the session. A batched prompt becomes one tile per message |
| Transcript, sent and read mail | `MailToolPart` (`apps/web/src/components/chat/`) | `send_message`, `reply_message`, `read_message` and a coordinator's `get_message` calls render as mail tiles, not tool rows, and stay out of the collapsed tool group (`agentMailToolCall`, `apps/web/src/lib/chat/agent-mail-tool-call.ts`). A sent tile shows the recipient and its live delivery state from the recipient's mailbox; a read tile is where pull-only mail enters the transcript |
| Per-tab banner | `AgentMailBanner` | A floating notice (`components/ui/floating-notice.tsx`) at the top right of environment tabs and coordinator conversations: beside the transcript column when there is room, a pill otherwise. Pending, failed, pull-only, waiting for an agent, budget or hourly-limit held; retry / resume / deliver now / discard |
| Messages for the user | `CoordinatorWorkerPrompts` (`apps/web/src/components/projects/`) | The `needsUser` messages nobody has dismissed, in the coordinator panel's "Waiting for you" notice, with their text and links; **Dismiss** records `userSeenAt` |
| Store full alert | `AgentMailFullNotice` (`apps/web/src/components/agent-mail/`) | One lasting toast while the command node's mail has no room for any message, opening Settings → Messaging; it clears itself when mail works again |
| Removed | — | The messages panel (`AgentMailPanel`), its title-bar button, the "Messages…" tab-menu and Agent info entries, and the unread-mail counts on sidebar rows were removed on 2026-11-18: mail is read inline. The renderer no longer offers composing mail to a tab or per-mailbox mute and inject overrides; the backend commands (`list_agent_mail_conversations`, `get_agent_mail_conversation`, `mute_agent_mail`, …) remain |
| Settings | Settings → Messaging | `enabled`, `paused`, `allowCrossProject`, `wakePeers`, `autonomousWakeBudget`, `hourlyWakeLimit`, `coordinatorStatusWakes` (`off` / `settled` / `stages`), `defaultInjectPolicy` (`off` / `idle`), `retentionDays` |
| Per-mailbox policy | `mute_agent_mail` | `inject`: inherit / off / idle; inbound and outbound mute. Backend command only; no renderer control sets it |

**Conversations.** A participant is a mailbox id (`agentMailParticipantKey`), so
history survives a tab's session being replaced, or a fixed key for the person
(`user`), external clients (`external`) and a project's workflows
(`system:<projectId>`). Mail is filed only in its recipient's mailbox, so a
conversation is A's mail from B plus B's mail from A
(`apps/backend/src/core/agent-mail-conversations.ts`). It is bounded by the
same retention and per-mailbox limits as everything else; a closed tab keeps
its name from the messages it sent.

Default inject policy is **off**. Idle delivery can start a billable turn,
including on a tab that has never been prompted, so it is opt-in per
install or per mailbox for unrouted mail (from the user, and `isolated`
mail). Coordinator-route mail wakes regardless. Peer mail wakes only after
**Wake peers** is turned on: it is off by default for the same reason, since
two peers answering each other start billable turns nobody asked for, and a
missing setting normalizes to off.

The user sender bypasses the sender `canSend` check.

## Mail tools and approval settings

A worker's mail tools (`AGENT_MAIL_TOOL_NAMES`) are always allowed, whatever
the environment's approval setting: they write only to this store, are rate
limited, and are how a worker reports back. Prompting for them would leave a
delegation waiting on a person; refusing them would leave the coordinator
waiting forever. The setting still governs edits, commands and every other
tool, including Orkestrator's ticket tools. An explicit `toolPolicy` deny still
wins.

| Provider | How |
| --- | --- |
| Claude | Added to `allowedTools`, which is what `dontAsk` (deny) runs; ask/auto never prompt |
| Codex | Per-tool `approval_mode = "approve"` on the `orkestrator` server (thread config and process overrides) |
| OpenCode | `allow` rules for `orkestrator_<tool>` ahead of the ask/deny default |
| Pi | The bridge's tool gate exempts them for any approval policy |
| Grok (ACP) | A permission request for a mail tool is answered with its allow option when it names the Orkestrator server: `orkestrator__<tool>` (Grok 1.0.46's own `server__tool` form) or `_meta["x.ai/tool"]` `{ namespace: "orkestrator", name }`. Never a bare `send_message`, which any server could offer. Grok 1.0.52 asks for its `use_tool` wrapper even under `--always-approve`, so for `use_tool` the name is the wrapped `rawInput.tool_name`, or the one the bridge recorded for the same call (`orkestratorToolPermissionOption`, `acp-session.ts`). The annotation result tools (`WEB_ANNOTATION_TOOL_NAMES`) are allowed the same way |
| Cursor | The SDK callback exempts exact worker tools on the injected Orkestrator connection unless explicitly denied. Other servers cannot claim the exemption by naming a tool `send_message`. |

`report_goal` shares the mail tools' footing: it never prompts, and it writes only
to Orkestrator's own record ([goals.md](goals.md)). So does `ask_agents`, which
writes only to that record and starts read-only sessions. Its answers come back as
a system-route notice ([suborks.md](suborks.md#results-delivery)). And so does
`convert_to_pipeline`, which only records an Auto-pipeline draft for the user to
review: it creates no ticket and starts no pipeline
([build-pipeline-view.md](build-pipeline-view.md#manual-auto-pipeline-promotion)).
Its name is `AGENT_AUTO_PIPELINE_TOOL_NAMES`, a dependency-free module so a
bridge does not load the draft schema for a name. `get_machine`
(`AGENT_MACHINE_TOOL_NAMES`) never prompts either: it only reads what the backend
already holds about its own machine.

## How each provider gets the tools

The store does not talk to vendors. Bridges (or OpenCode’s server) must
load the Agent Tools MCP URL and token. Launchers put
`ORKESTRATOR_AGENT_MCP_URL` / `ORKESTRATOR_AGENT_MCP_TOKEN` on the bridge
process. Claude, Codex, Pi, Cursor, and Grok can also take a **per-tab**
`agentMcp` on create/prompt so sibling tabs do not share one identity.

| Provider | MCP client | How Orkestrator is attached | Per-tab `agentMcp` |
| --- | --- | --- | --- |
| Claude native | Vendor SDK | `mcpServers.orkestrator` | Yes |
| Codex native | app-server config | `mcp_servers.orkestrator` | Yes |
| OpenCode native | Runtime servers (`PUT /api/experimental/mcp/:server`) | The tab's own server, `orkestrator_tab_<id>`, registered per session (`opencode2/mcp.ts`) | Yes — the session's rules deny every other tab's server |
| Pi native | Bridge-owned client (`pi-bridge/src/mcp.ts`) | Env, then per-tab `agentMcp` | Yes |
| Cursor native | SDK `AgentOptions.mcpServers` | Per-tab `agentMcp`, else process env | Yes |
| Grok native | ACP `session/new` / `session/load` | `configuredAcpMcpServers(state.agentMcp)` | Yes |
| Claude tmux | CLI `--mcp-config` | Written next to the tmux session | Session-scoped file |
| Terminal claude / codex / opencode | Whatever the user configured | Container/host may export the env vars; no Orkestrator-owned attach | No |
| Terminal cursor / grok / pi | n/a | No mailbox (not in `TERMINAL_TYPES`) | n/a |

Coordinator conversations do **not** get Agent Tools. Their bridges receive
the Control MCP URL in the same env var names, with a coordinator
credential.

`dispatchMailInject` is the same native path for every platform. There is
no Cursor- or Grok-specific inject implementation.

## Capability table

`agentMailCapabilities(tabType, agent, locked)` in
`packages/protocol/src/agent-mail.ts` is the single source. Native entries
are also published as `NATIVE_AGENT_MAIL_CAPABILITIES`. Coordinator
delegation is `mcpClient && canInject`
(`coordinator/providers.ts`).

| Context | canPull | canSend | canInject |
| --- | --- | --- | --- |
| Native Claude / Codex / OpenCode / Pi / Cursor / Grok (locked) | yes | yes | yes |
| Native, unlocked or no agent yet | no | no | no |
| Claude tmux | yes | yes | yes |
| Build pipeline worker (`pipeline-worker`, with an agent) | yes | yes | yes |
| Terminal claude / codex / opencode | yes | yes | no |
| Any other tab | no | no | no |

Unlocked native tabs (composer open, platform not chosen) are UI-only so a
half-created tab cannot consume the environment credential.

A build pipeline worker's mailbox answers only to its own turn's identity: a
mailbox-scoped credential, its workflow-result capability, or (OpenCode, whose
connection is environment-wide) the signed `mailCapability` argument its turn
was given. The environment credential alone cannot claim it
([coordinator.md](coordinator.md#pipeline-worker-mailboxes)).

## Provider notes

**Claude native.** Reference implementation: per-turn MCP, idle inject via
`dispatchPromptInternal`, presence from the SDK activity snapshot. Qualified
for coordinator delegation.

**Codex native.** Same flags. Per-turn MCP into generated app-server
config. Qualified for coordinator delegation.

**OpenCode native.** Flags are on. Each session registers its tab's own
Orkestrator server on the environment's OpenCode server, with the tab's
credential (`orkestrator_tab_<id>`, `opencode2/mcp.ts`); other sessions'
permission rules deny it, so the credential reaches only its own session and
the tab is its own mailbox. Result turns use the session's own workflow-result
server (`orkestrator_wr_<id>`), granted for the turn only. Until 2026-11-11 OpenCode
1.x registered one environment-wide `orkestrator` server, and each turn's
trusted system text named its tab for the agent to pass as `tabId`.

**Pi native.** Flags are on. Pi's SDK sessions load no MCP client; the bridge
owns one and registers Orkestrator tools through an inline extension.
Terminal `pi` tabs are not mailboxes. Qualified for coordinator
delegation.

**Cursor native.** Flags are on. The SDK bridge injects `orkestrator` from
a per-tab `agentMcp` or, as fallback, process env. A rotated tab token
detaches and resumes the same SDK agent; the bearer is never persisted.
Qualified for coordinator delegation at `provider-configured`.

**Grok native.** Flags are on. ACP `session/new` and `session/load` pass
`configuredAcpMcpServers(state.agentMcp)`. A rotated tab token closes that
session’s CLI child and reloads it; it is never written into process env.
Qualified for coordinator delegation when the host safety setting admits
`advisory`.

**Claude tmux.** Pull, send, and inject are on. Inject submits through the
tmux prompt queue (`prompt-queue-drainer.ts`) and does not restart a
stopped pane. MCP is a `--mcp-config` file for that session.

**Terminal claude / codex / opencode.** Addressable, pull and send on,
inject off by design — there is no durable activity signal safe enough to
wake a PTY. Whether the CLI actually has Orkestrator MCP depends on the
user’s own config plus exported env vars. That is a weaker, unowned path.

## Settings that apply to every provider

Defaults (`DEFAULT_AGENT_MESSAGING_SETTINGS`):

- `enabled: true`
- `paused: false`
- `allowCrossProject: false`
- `defaultInjectPolicy: "off"`
- `wakePeers: false`
- `autonomousWakeBudget: 16`
- `hourlyWakeLimit: 40`
- `coordinatorStatusWakes: "settled"`
- `retentionDays: 14`

Disable messaging and the Agent Tools server omits the mail tools.
Pause accepts new mail and stops the drain. Cross-project discovery is
off unless the setting is on; those messages still never inject.

## Feature matrix

Legend: **Y** = implemented and gated on. **N** = not available. **P** =
partial (code path exists but identity, policy, or ownership is weaker
than the complete row). **—** = not applicable.

“Complete” is the first data column: the union of what the store, Agent
Tools, idle inject, and routed wake already implement for a
locked native mailbox.

### Native agent tabs (`agent-native`)

| Feature | Complete | Claude | Codex | OpenCode | Pi | Cursor | Grok |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Durable mailbox | Y | Y | Y | Y | Y | Y | Y |
| Directory / compose target (`canPull`) | Y | Y | Y | Y | Y | Y | Y |
| Agent send / reply | Y | Y | Y | Y | Y | Y | Y |
| Agent pull / read / ack | Y | Y | Y | Y | Y | Y | Y |
| Sent-message status | Y | Y | Y | Y | Y | Y | Y |
| Idle inject (carrier → new turn) | Y | Y | Y | Y | Y | Y | Y |
| Presence-gated drain | Y | Y | Y | Y | Y | Y | Y |
| Orkestrator MCP loaded | Y | Y | Y | Y | Y | Y | Y |
| Mail tools actually succeed | Y | Y | Y | Y | Y | Y | Y |
| Per-tab MCP credential | Y | Y | Y | P | Y | Y | Y |
| User inbox + banner | Y | Y | Y | Y | Y | Y | Y |
| Coordinator delegation | Y | Y | Y | Y | Y | Y | Y |
| Routed wake (coordinator, peer) | Y | Y | Y | Y | Y | Y | Y |

OpenCode’s **P** on per-tab credentials: the connection is
environment-level, so each turn is told its tab and claims it with `tabId`.
The shared connection cannot act as another platform's native tab, but two
OpenCode tabs in one environment share one connection, and nothing below
the prompt stops one from claiming the other's `tabId`.

### Other tab kinds and callers

| Feature | Complete native | Claude tmux | Term. claude/codex/opencode | Term. cursor/grok/pi | Control MCP external | User UI |
| --- | --- | --- | --- | --- | --- | --- |
| Addressable mailbox | Y | Y | Y | N | — | — |
| Agent pull / send | Y | Y | Y | N | N | — |
| Idle inject | Y | Y | N | N | N (never) | via policy / retry |
| Orkestrator-owned MCP attach | Y | Y | P | N | operator credential | — |
| Coordinator delegation | Y | — | — | — | — | — |

Terminal cursor/grok/pi are not in `TERMINAL_TYPES`, so they never enter
the store. Cursor has no terminal product path.

## Gaps versus complete

These are the differences that matter. They are flags and wiring, not
missing store features.

1. **Terminal claude / codex / opencode cannot be woken.** Pull and send
   are on so a CLI that has MCP can participate; inject is off because
   there is no safe idle signal for a PTY. That is a designed subset, not
   an unfinished native port.

2. **Terminal pi / grok are not addressable.** They do not get a mailbox.
   Cursor has no terminal mode.

3. **Control MCP external send is inbox-only.** By design: an operator
   token must not start an agent turn.

4. **OpenCode MCP is environment-scoped.** Each turn is told its own tab,
   and the shared connection cannot act as another platform's tab, but
   OpenCode tabs in one environment can still claim each other's `tabId`.

Nothing in the store is Claude-specific. A provider that can load MCP,
ack a carrier, and accept `dispatchMailInject` is complete once the
capability row says so.

## Where to look

| Topic | Path |
| --- | --- |
| Which agents exist and what each may do | `apps/backend/src/core/coordinator/agent-access.ts`, `commands/registry-agent-access.ts`, `control-mcp/home-agent-access.ts` |
| Protocol, flags, reading a carrier back | `packages/protocol/src/agent-mail.ts` |
| Rendering a carrier | `packages/protocol/src/agent-mail-carrier.ts` |
| Persist, send, inject policy | `apps/backend/src/core/storage/agent-mail.ts` |
| Making room, and what is protected | `apps/backend/src/core/storage/agent-mail-room.ts` |
| Reports and wakes that wait for room | `apps/backend/src/core/coordinator/refused-reports.ts` |
| Drain, batch, presence cache | `apps/backend/src/core/agent-mail-service.ts` |
| Native inject / presence | `apps/backend/src/core/native-agent/service.ts` |
| Tmux inject | `apps/backend/src/core/prompt-queue-drainer.ts` |
| Agent Tools mail | `apps/backend/src/core/agent-tools-messaging.ts` |
| Control MCP mail | `apps/backend/src/core/control-mcp/server.ts` |
| Delegation = MCP ∧ inject | `apps/backend/src/core/coordinator/providers.ts` |
| UI commands | `apps/backend/src/core/commands/registry-mail.ts` |
| Conversations (pairs) | `apps/backend/src/core/agent-mail-conversations.ts` |
| Settings / banner | `apps/web/src/components/settings/MessagingSettings.tsx`, `apps/web/src/components/agent-mail/` |
| Transcript tiles | `apps/web/src/lib/chat/client-only-messages.ts` (carrier → rows), `apps/web/src/lib/chat/agent-mail-tool-call.ts` (mail tool calls), `apps/web/src/components/chat/MailTile.tsx`, `MailToolPart.tsx` |
| Main / side coordinator, respawn | `apps/backend/src/core/coordinator/service.ts`, `packages/protocol/src/coordinator.ts` |
| Coordinator status wakes | `apps/backend/src/core/coordinator/status-wakes.ts` |
| Node mail (leaf side, outbox, collection) | `apps/backend/src/core/nodes/node-mail.ts`, `node-mail-collector.ts`, `node-mail-retries.ts`, `node-coordination.ts` |
| Coordinator notices (who hears one, usage-limit stops) | `apps/backend/src/core/coordinator/notice-router.ts`, `coordinator/usage-limit-notices.ts`, `@orkestrator/protocol/coordinator-notices` |
| Coordinator ↔ coordinator node mail | `apps/backend/src/core/coordinator/node-coordinator-mail.ts`, `node-mail-reply-target.ts`; scenarios in `coordinator/node-coordinator-mail.test.ts` |
| Multi-actor scenarios | `apps/backend/src/core/agent-mail-scenarios.test.ts` on `agent-mail-world-test-support.ts` |
| Build pipeline workers | `packages/protocol/src/pipeline-worker-mail.ts`, `apps/backend/src/core/build-pipeline/worker-mail.ts`, `build-pipeline/pipeline-worker-identity.ts`, `build-pipeline/worker-transcript.ts` |
