import { Layers3, Loader2, MessageSquare, Play } from "lucide-react";
import { TicketList, TicketListError, TicketRow } from "@/components/tickets/TicketList";
import { ticketStatuses, type TicketState } from "@/components/tickets/TicketStatus";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";
import type { FeaturePlan, FeatureStoryCard } from "@/stores/featurePlanStore";
import { useKanbanStore, type KanbanTask } from "@/stores/kanbanStore";
import { isKanbanBuildRunning, useTicketPipeline } from "./KanbanCard";

/**
 * A story's own board ticket and its state. Converting a plan creates one
 * Kanban ticket per story and records it as the story's `ticketId`; before
 * that the story is a draft.
 */
export function storyTicket(
  story: Pick<FeatureStoryCard, "ticketId">,
  board: ReadonlyMap<string, KanbanTask>,
  boardSettled: boolean,
): { task?: KanbanTask; status: TicketState } {
  if (!story.ticketId) return { status: "draft" };
  const task = board.get(story.ticketId);
  if (task) return { task, status: task.status };
  return { status: boardSettled ? "unavailable" : "loading" };
}

/** A linked story reads its ticket's current text: the board is where it is edited. */
export function ticketStory(story: FeatureStoryCard, task?: KanbanTask): FeatureStoryCard {
  if (!task) return story;
  return {
    ...story,
    title: task.title,
    description: task.bodyOmitted
      ? (task.sections.summary ?? task.sections.problem ?? task.sections.context ?? "")
      : task.description,
    acceptanceCriteria: task.sections?.acceptanceCriteria?.map((item) => item.text) ?? [],
  };
}

export function StoryBuildButton({
  task,
  onBuild,
}: {
  task: KanbanTask;
  onBuild: (id: string) => void;
}) {
  const pipeline = useTicketPipeline(task);
  const start = useKanbanStore((s) => s.buildStarts.get(task.id));
  const busy = start?.status === "starting" || isKanbanBuildRunning(pipeline?.phase);
  return (
    <Button
      size="sm"
      variant="outline"
      className="h-7 gap-1.5 rounded-md border-border bg-foreground/[0.035] px-2.5 text-xs font-medium shadow-none hover:border-primary/40 hover:bg-primary/15"
      aria-label={(busy ? "Building " : "Build ") + task.title}
      disabled={busy}
      onClick={() => onBuild(task.id)}
    >
      {busy ? <Loader2 className="animate-spin" /> : <Play className="size-3 fill-current" />}
      {busy ? "Building" : "Build"}
    </Button>
  );
}

export function FeatureStoriesPanel({
  feature,
  board,
  onOpenStory,
  onOpenTicket,
  onBuild,
}: {
  feature: FeaturePlan;
  board: ReadonlyMap<string, KanbanTask>;
  onOpenStory: (id: string) => void;
  /** Opens a plan's legacy whole-plan build ticket (`buildTaskId`). */
  onOpenTicket?: (task: KanbanTask) => void;
  /** Starts the build of one story's ticket. */
  onBuild: (taskId: string) => void;
}) {
  const loaded = useKanbanStore(
    (s) => s.currentProjectId === feature.projectId && s.tasksSource !== "none",
  );
  const failed = useKanbanStore(
    (s) => s.currentProjectId === feature.projectId && s.taskLoadResult === "failed",
  );
  const reload = useKanbanStore((s) => s.loadTasks);
  const settled = loaded || failed;
  const rows = feature.stories.map((saved) => {
    const linked = storyTicket(saved, board, settled);
    return { id: saved.id, story: ticketStory(saved, linked.task), ...linked };
  });
  const done = rows.filter((row) => row.status === "done").length;
  // A plan built before stories had their own tickets keeps its one build ticket.
  const legacy = feature.buildTaskId
    ? storyTicket({ ticketId: feature.buildTaskId }, board, settled)
    : undefined;
  const usesBoard = !!legacy || feature.stories.some((story) => story.ticketId);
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
        {rows.length > 0 && (
          <div className="mt-5 flex items-center gap-3">
            <div className="flex flex-1 gap-1" aria-hidden="true">
              {rows.map((row) => (
                <div
                  key={row.id}
                  className={cn(
                    "h-1 flex-1 rounded-full",
                    row.task ? ticketStatuses[row.status].accent : "bg-foreground/10",
                  )}
                />
              ))}
            </div>
            <span className="text-xs tabular-nums text-muted-foreground">
              {done} of {rows.length} done
            </span>
          </div>
        )}
        {usesBoard && failed && (
          <TicketListError
            message="Could not refresh Kanban. Ticket details may be out of date."
            onRetry={() => void reload(feature.projectId)}
          />
        )}
        {legacy && (
          <section aria-label="Build ticket" className="mt-4">
            <PageHeader size="section" title="Build ticket" />
            <TicketRow
              title={legacy.task?.title ?? "Build ticket"}
              description={
                legacy.status === "unavailable"
                  ? "This ticket is no longer on the board."
                  : "The stories were copied into this ticket when the build started. Refining a story changes the plan, not this ticket."
              }
              status={legacy.status}
              onOpen={() => {
                if (legacy.task) onOpenTicket?.(legacy.task);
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
          renderItem={({ story, task, status }) => (
            <TicketRow
              title={story.title}
              description={story.description}
              criteria={story.acceptanceCriteria.length}
              status={status}
              onOpen={() => onOpenStory(story.id)}
              metadata={
                task && (
                  <button
                    type="button"
                    className="focus-hairline inline-flex items-center gap-1 rounded-sm hover:text-foreground"
                    onClick={() => onOpenStory(story.id)}
                  >
                    <MessageSquare className="size-3" />
                    Refine
                  </button>
                )
              }
              actions={task && <StoryBuildButton task={task} onBuild={onBuild} />}
            />
          )}
        />
      </div>
    </ScrollArea>
  );
}
