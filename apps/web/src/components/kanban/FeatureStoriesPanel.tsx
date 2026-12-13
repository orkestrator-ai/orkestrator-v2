import { Layers3, MessageSquare } from "lucide-react";
import { TicketList, TicketListError, TicketRow } from "@/components/tickets/TicketList";
import { ticketStatuses, type TicketState } from "@/components/tickets/TicketStatus";
import { TicketBuildButton } from "@/components/tickets/TicketBuildButton";
import { PageHeader } from "@/components/ui/page-header";
import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";
import type { FeaturePlan } from "@/stores/featurePlanStore";
import { useKanbanStore, type KanbanTask } from "@/stores/kanbanStore";
import { isKanbanBuildRunning, useTicketPipeline } from "./KanbanCard";

export function StoryBuildButton({
  task,
  onBuild,
}: {
  task: KanbanTask;
  onBuild: (task: KanbanTask) => void;
}) {
  const pipeline = useTicketPipeline(task);
  const starting = useKanbanStore((s) => s.buildStarts.get(task.id)?.status === "starting");
  const busy = starting || isKanbanBuildRunning(pipeline?.phase);
  return <TicketBuildButton title={task.title} busy={busy} onBuild={() => onBuild(task)} />;
}

export function FeatureStoriesPanel({
  feature,
  board,
  onOpenStory,
  onBuild,
}: {
  feature: FeaturePlan;
  board: ReadonlyMap<string, KanbanTask>;
  onOpenStory: (id: string) => void;
  onBuild?: (task: KanbanTask) => void;
}) {
  const loaded = useKanbanStore(
    (s) => s.currentProjectId === feature.projectId && s.tasksSource !== "none",
  );
  const failed = useKanbanStore(
    (s) => s.currentProjectId === feature.projectId && s.taskLoadResult === "failed",
  );
  const reload = useKanbanStore((s) => s.loadTasks);
  const linked = feature.stories.some((story) => story.ticketId);
  const rows = feature.stories.map((story) => {
    const task = story.ticketId ? board.get(story.ticketId) : undefined;
    const status: TicketState =
      task?.status ?? (!story.ticketId ? "draft" : loaded || failed ? "unavailable" : "loading");
    return { id: story.id, story, task, status };
  });
  const done = rows.filter((row) => row.status === "done").length;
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
        {linked && (loaded || !failed) && (
          <div className="mt-4 flex items-center gap-3">
            <div aria-hidden className="flex min-w-0 flex-1 gap-1 overflow-hidden">
              {rows.map((row) => (
                <span
                  key={row.id}
                  className={cn("h-1 flex-1 rounded-full", ticketStatuses[row.status].accent)}
                />
              ))}
            </div>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {loaded ? `${done} of ${rows.length} done` : "Loading tickets…"}
            </span>
          </div>
        )}
        {linked && failed && (
          <TicketListError
            message="Could not refresh Kanban. Ticket details may be out of date."
            onRetry={() => void reload(feature.projectId)}
          />
        )}
        <div className="mt-4">
          <PageHeader size="section" title="Stories" count={rows.length} />
        </div>
        <TicketList
          label="Stories"
          items={rows}
          renderItem={({ story, task, status }) => (
            <TicketRow
              title={task?.title ?? story.title}
              description={
                task?.sections.summary ??
                task?.sections.problem ??
                task?.sections.context ??
                story.description
              }
              criteria={
                task?.sections.acceptanceCriteria?.length ?? story.acceptanceCriteria.length
              }
              status={status}
              onOpen={() => onOpenStory(story.id)}
              metadata={
                (task || !story.ticketId) && (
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
              actions={task && onBuild && <StoryBuildButton task={task} onBuild={onBuild} />}
            />
          )}
        />
      </div>
    </ScrollArea>
  );
}
