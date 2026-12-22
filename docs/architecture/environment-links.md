# Environment links

An agent's reply can name an environment as a link. Clicking it opens that
environment in the window, on whichever project and machine it is, and on one of
its tabs when the link names one. It works the same in a paragraph, a list and a
table, with plain or inline-code link text, while the reply streams and after.

## Format

```text
[visible name](orkestrator-environment://<nodeId>/<environmentId>)
[visible name](orkestrator-environment://<nodeId>/<environmentId>/<tabId>)
```

It is an ordinary Markdown link. The address names the machine, the environment
and optionally a tab by ID, each percent-encoded. A name is only ever the
visible text, so two environments with the same name never get confused.

`packages/protocol/src/environment-links.ts` formats and parses it. The parser
accepts exactly that shape. It refuses a query, a fragment, extra segments, an
ID that is too long or has other characters, a tab ID with control or
text-direction characters, and an address over 1,024 characters. The scheme is
used nowhere else and is not registered with the operating system, so a link in
another app does not open Orkestrator.

Nothing is guessed. Plain text or inline code that happens to match an
environment's name stays text.

## Where agents get the address

An agent copies the address from a tool result and never builds one. Every
record in a coordinator's tool result that identifies an environment has
`environmentLink`. When the record also identifies a tab, the link opens that
tab. A result with `addressFindingsTabId` also has `addressFindingsLink`.

| Conversation | Results with links |
| --- | --- |
| Project coordinator and its side agents | Environments, tabs and agents (`list_environments` with its other-machine rows, `get_environment`, `list_tabs`, `list_agents`, the tab reads), launches and prompts (`launch_environment`, `launch_job`, `send_prompt_to_tab`, `fork_worker`), `list_workflows`, Build pipelines, Multi Reviews and saved graph runs, pull request actions, `list_mailboxes`, `read_node_environment` |
| Top-level Orkestrator conversation | `get_project_status`: each environment and pipeline, on its own machine |

`apps/backend/src/core/control-mcp/environment-links.ts` adds them in one pass
over the finished result. The machine is the one the record names, then the one
the call named, then this backend. When none of these is known, the result has
no link. Some things have none on purpose:

- **Text and tickets.** Transcripts, messages, reports and ticket fields are
  never searched for IDs. A ticket's environment can belong to another board's
  machine.
- **Pipeline workers.** A pipeline worker's address is a mailbox, not a tab, so
  its link opens the environment.
- **Operator credentials.** Voice and external clients have no transcript that
  opens these links.

`COORDINATOR_ENVIRONMENT_LINK_RULE` (`packages/protocol/src/coordinator.ts`) is
the one-line instruction to use them. A new tool needs no work when its result
uses `environmentId`, `tabId` and `nodeId` under a key in that module's
`STRUCTURAL_KEYS`.

## What a click does

The text is untrusted, so a link only navigates. It never starts, stops,
approves, sends or changes anything, and never opens a page or another window.
Unlike a click on a sidebar row, it does not start a stopped environment, even
when that setting is on.

`openEnvironmentLink` (`apps/web/src/lib/open-environment-link.ts`) looks the IDs
up in what the window already knows, and opens only an exact match on an
available machine:

| Target | Result |
| --- | --- |
| Known, on this or another machine | Opens in the window, as its sidebar row would |
| Names a tab | Opens on that tab |
| The tab is gone | Opens the environment and says "That tab is no longer open" |
| Deleted or unknown environment | Opens nothing and says it is not available, naming another machine |
| Being deleted | Opens nothing and says so |
| Machine offline | Opens nothing and says "`<machine>` is unavailable" |
| Machine the window does not know | Opens nothing and says so |
| Machines or their environments still loading | Opens nothing and says to try again |
| Malformed or hostile address | Is not a link: the text renders as plain text and the rest of the reply is unaffected |

An environment can be deleted after the window last heard from its machine. Its
own machine then answers that it is gone, and the window goes back to what it
was showing and says so.

Whether a tab is gone is read from the environment's saved layout on its own
machine, because a stopped environment loads no layout in the window. While the
environment is still being set up, or when that read fails, nothing is claimed.

## Rendering

`MessageMarkdown`'s `EnvironmentLink` renders the link with the link role, a tab
stop and Enter activation, and no `href`. Without one, middle-click, a modifier
key and the browser's own menu have nowhere to go. The narrow layout closes the
projects drawer on a click, as it does for a sidebar row.

Every other link is unchanged: files, pull requests, previews and web pages go
through `ExternalMarkdownLink`.

## Related

- `?resource=` addresses from **Copy link** are page URLs for a browser
  ([federation.md](federation.md)). They name no tab.
- [Environment mentions](coordinator.md#environment-mentions) are the other
  direction: the user naming an environment to an agent.
- Tests: `packages/protocol/src/environment-links.test.ts`,
  `MessageMarkdown.environment-links.test.tsx`,
  `control-mcp/environment-links.test.ts` and `e2e/EnvironmentLinks.spec.ts`.
