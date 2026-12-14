import { Layers3, MessageSquare } from "lucide-react";
import { TicketList, TicketListError, TicketRow } from "@/components/tickets/TicketList";
import { type TicketState } from "@/components/tickets/TicketStatus";
import { PageHeader } from "@/components/ui/page-header";
import { ScrollArea } from "@/components/ui/scroll-area";
import type { FeaturePlan } from "@/stores/featurePlanStore";
import { useKanbanStore, type KanbanTask } from "@/stores/kanbanStore";

/**
 * The board ticket a feature plan was built as, and its state. A plan's build
 * creates one ticket holding every story and records it on the plan
 * (`buildTaskId`); stories carry no ticket of their own. Before a build the
 * plan is a draft; after it, every story shares that ticket's state.
 */
export function featureBuildTicket(
  feature: Pick<FeaturePlan, "buildTaskId">,
  board: ReadonlyMap<string, KanbanTask>,
  boardSettled: boolean,
): { task?: KanbanTask; status: TicketState } {
  if (!feature.buildTaskId) return { status: "draft" };
  const task = board.get(feature.buildTaskId);
  if (task) return { task, status: task.status };
  return { status: boardSettled ? "unavailable" : "loading" };
}

export function FeatureStoriesPanel({
  feature,
  board,
  onOpenStory,
  onOpenTicket,
}: {
  feature: FeaturePlan;
  board: ReadonlyMap<string, KanbanTask>;
  onOpenStory: (id: string) => void;
  /** Opens the plan's build ticket. */
  onOpenTicket?: (task: KanbanTask) => void;
}) {
  const loaded = useKanbanStore(
    (s) => s.currentProjectId === feature.projectId && s.tasksSource !== "none",
  );
  const failed = useKanbanStore(
    (s) => s.currentProjectId === feature.projectId && s.taskLoadResult === "failed",
  );
  const reload = useKanbanStore((s) => s.loadTasks);
  const built = featureBuildTicket(feature, board, loaded || failed);
  const ticket = built.task;
  // Rows show the story as planned and refined: that is what the plan's
  // Build sends. The ticket's own fields appear only on its row.
  const rows = feature.stories.map((story) => ({ id: story.id, story }));
  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="mx-auto max-w-[960px] px-4 pt-4 pb-8 @3xl:px-8 @3xl:pt-7">
        <div className="hidden @3xl:block">
          <PageHeader
            icon={<Layers3 />}
            title={feature.title || "New feature"}
            description={feature.summary}
          />
        </div>
        {feature.summary && (
          <p className="line-clamp-3 text-[13px] leading-5 text-muted-foreground [overflow-wrap:anywhere] @3xl:hidden">
            {feature.summary}
          </p>
        )}
        {feature.buildTaskId && failed && (
          <TicketListError
            message="Could not refresh Kanban. The build ticket may be out of date."
            onRetry={() => void reload(feature.projectId)}
          />
        )}
        {feature.buildTaskId && (
          <section aria-label="Build ticket" className="mt-4">
            <PageHeader size="section" title="Build ticket" />
            <TicketRow
              title={ticket?.title ?? "Build ticket"}
              description={
                built.status === "unavailable"
                  ? "This ticket is no longer on the board."
                  : "The stories were copied into this ticket when the build started. Refining a story changes the plan, not this ticket."
              }
              status={built.status}
              onOpen={() => {
                if (ticket) onOpenTicket?.(ticket);
              }}
            />
          </section>
        )}
        <div className="mt-4">
          <PageHeader size="section" title="Stories" count={rows.length} />
        </div>
        <TicketList
          label="Stories"
          items={rows}
          renderItem={({ story }) => (
            <TicketRow
              title={story.title}
              description={story.description}
              criteria={story.acceptanceCriteria.length}
              status={built.status}
              onOpen={() => onOpenStory(story.id)}
              metadata={
                <button
                  type="button"
                  className="focus-hairline inline-flex items-center gap-1 rounded-sm hover:text-foreground"
                  onClick={() => onOpenStory(story.id)}
                >
                  <MessageSquare className="size-3" />
                  Refine
                </button>
              }
            />
          )}
        />
      </div>
    </ScrollArea>
  );
}
