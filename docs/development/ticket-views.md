# Page headers, pickers and ticket lists

Use these components for a page with one main action, a single selection, or a collection of tickets. The screen supplies data, labels and callbacks. The components supply the layout, theme colours, focus styles and type sizes.

## Running examples

Start the component fixture from the repository root in a free terminal.

```sh
bun --cwd=apps/web x vite ../../e2e/fixture --config vite.fixture.config.ts --host 127.0.0.1
```

Open the printed local address with one of these paths. Resize the browser or its containing pane. Try 1024 and 390 pixels, then 320 pixels with the long title. Stop the fixture with Ctrl+C.

| Path | What to try |
| --- | --- |
| `/ticket-views` | Select a feature, open a story, refine it or open its Build dialog. |
| `/ticket-views?drafts` | Compare stories without ticket links and the plan-level Build action. |
| `/ticket-views?long&updates` | Press **Simulate build start**. The first row changes to In progress and its Build button becomes disabled. |
| `/ticket-views?view=kanban` | Compare the same tickets as cards. In a compact pane, swipe or use **Jump to column**. |
| `/ticket-views?view=kanban&state=empty` | Check the drop targets. |
| `/ticket-views?state=loading` | Inspect the labelled skeletons. |
| `/ticket-views?state=error` | Check the alert and Retry button. |

Both views accept `state=empty`, `state=loading` and `state=error`. The fixture keeps returning the requested state. The [browser checks](../../e2e/TicketViews.spec.ts) clear the error before pressing Retry. The [fixture](../../e2e/fixture/TicketViewsFixture.tsx) supplies linked tickets locally and runs no builds or agents.

```sh
mise run test:logged -- --name ticket-views -- bunx playwright test --config e2e/playwright.config.ts TicketViews.spec.ts
```

## Compose a page

```tsx
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { Picker } from "@/components/ui/picker";
import { TicketList, TicketListError, TicketRow } from "@/components/tickets/TicketList";
import { TicketStatus } from "@/components/tickets/TicketStatus";
import { TicketBuildButton } from "@/components/tickets/TicketBuildButton";

<PageHeader
  title={project.name}
  description={project.summary}
  actions={<Button size="sm" onClick={create}>New ticket</Button>}
/>
<Picker
  label="Switch project"
  options={projects.map(({ id, name }) => ({ value: id, label: name }))}
  value={project.id}
  onChange={selectProject}
/>
<PageHeader size="section" title={<TicketStatus heading status="review" />} count={tickets.length} />
{failed && <TicketListError message="Could not refresh tickets." onRetry={reload} />}
<TicketList
  label="Tickets in review"
  items={tickets}
  loading={loading && "Loading tickets"}
  empty={loaded && !failed && "No tickets in review"}
  renderItem={(ticket) => (
    <TicketRow
      title={ticket.title}
      description={ticket.sections.summary}
      status={ticket.status}
      onOpen={() => open(ticket)}
      actions={
        <TicketBuildButton title={ticket.title} busy={isBusy(ticket)} onBuild={() => launch(ticket)} />
      }
    />
  )}
/>
```

- [PageHeader](../../apps/web/src/components/ui/page-header.tsx) uses a two-line page heading or a compact section heading. Give it an optional icon, description, count and actions. Its parent controls outer spacing. Keep action labels short.
- [Picker](../../apps/web/src/components/ui/picker.tsx) wraps the app's Select. Give each option a unique non-empty string value and a text label, optionally an icon or disabled state. The current value belongs to the caller. Enter opens the picker, arrows move focus, Enter selects and Escape cancels. A check marks the selected option.
- [TicketStatus](../../apps/web/src/components/tickets/TicketStatus.tsx) pairs a distinct icon with text. Use the same status map for decorative accents. Keep the text visible.
- [TicketList](../../apps/web/src/components/tickets/TicketList.tsx) keys items by stable id. Use `cards` for spaced draggable cards or the default divided rows. Supply a loading label, or `true` when one labelled region covers all columns. Keep the last snapshot during a refresh. Show an alert alongside stale rows on failure and supply empty content only after a successful read.
- [TicketRow](../../apps/web/src/components/tickets/TicketList.tsx) keeps its title button, optional metadata controls and trailing actions separate. The [Build button](../../apps/web/src/components/tickets/TicketBuildButton.tsx) calls the supplied launcher. It consumes the busy state and never dispatches a build on its own.

[Features](../../apps/web/src/components/kanban/FeatureStoriesPanel.tsx) reads each explicit story link against the current project's board. A missing linked ticket has no Build action. For plans without story links, Features retains the plan-level Build or Resume build control. [Kanban](../../apps/web/src/components/kanban/KanbanBoard.tsx) owns the shared ticket launcher, drag targets and board reads.
