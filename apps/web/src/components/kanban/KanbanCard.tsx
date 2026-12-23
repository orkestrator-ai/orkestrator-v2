import { TicketPriorityBadge } from "./TicketPriority";
import { memo, useRef, useEffect } from "react";
import { useDraggable } from "@dnd-kit/core";
import {
  CheckCircle2,
  MessageSquare,
  MoreHorizontal,
  Network,
  Link2,
  RotateCcw,
  Server,
  Share2,
  SquareArrowOutUpRight,
} from "lucide-react";
import { acceptanceCriteriaTally } from "@orkestrator/protocol/ticket-sections";
import { kanbanCommentCount, useKanbanStore, type KanbanTask } from "@/stores/kanbanStore";
import {
  isActiveBuildPhase,
  useBuildPipelineStore,
  type BuildPhase,
  type BuildPipeline,
} from "@/stores/buildPipelineStore";
import { ticketStatuses } from "@/components/tickets/TicketStatus";
import { TicketBuildButton } from "@/components/tickets/TicketBuildButton";
import { Button } from "@/components/ui/button";
import { ContextMenuItem } from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { rowPropsEqual } from "@/lib/row-props-equal";
import { useMinuteClock } from "@/hooks/useMinuteClock";
import { ticketCardTime } from "./ticket-view/ticket-times";
import { ticketLabelClassName } from "./ticket-label-style";
import { TicketContextMenu } from "./TicketContextMenu";
import { laterPhaseLabel } from "@/components/build-pipeline/pipeline-test-step";
import { kanbanEnvironmentError, pipelineSetupError } from "./kanban-build-start";
import type { EnvironmentStatus } from "@/types";

/** Labels a card names before folding the rest into "+N". */
const CARD_LABEL_LIMIT = 3;

/** The label chips on a card; the drag placeholder renders the same row so it keeps the height. */
function CardLabels({ labels }: { labels: readonly string[] }) {
  if (labels.length === 0) return null;
  return (
    <div data-testid="kanban-card-labels" className="mt-2 flex flex-wrap items-center gap-1">
      {labels.slice(0, CARD_LABEL_LIMIT).map((label) => (
        <span
          key={label}
          data-testid="kanban-card-label"
          title={label}
          className={cn(
            "max-w-[9rem] truncate rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none",
            ticketLabelClassName(label),
          )}
        >
          {label}
        </span>
      ))}
      {labels.length > CARD_LABEL_LIMIT && (
        <span
          className="px-0.5 text-[10px] text-muted-foreground"
          title={labels.slice(CARD_LABEL_LIMIT).join(", ")}
        >
          +{labels.length - CARD_LABEL_LIMIT}
        </span>
      )}
    </div>
  );
}

function getBuildPhaseDisplay(phase: BuildPhase): { label: string; className: string } {
  switch (phase) {
    case "creating-environment":
      return {
        label: "Creating env",
        className: "bg-blue-500/15 text-blue-400 border-blue-500/30",
      };
    case "starting-environment":
      return {
        label: "Starting env",
        className: "bg-blue-500/15 text-blue-400 border-blue-500/30",
      };
    case "waiting-for-setup":
      return { label: "Setting up", className: "bg-blue-500/15 text-blue-400 border-blue-500/30" };
    case "building":
      return { label: "Building", className: "bg-amber-500/15 text-amber-400 border-amber-500/30" };
    case "reviewing":
      return {
        label: "Reviewing",
        className: "bg-purple-500/15 text-purple-400 border-purple-500/30",
      };
    case "addressing-findings":
      return {
        label: "Addressing findings",
        className: "bg-amber-500/15 text-amber-400 border-amber-500/30",
      };
    case "verifying":
      return { label: "Verifying", className: "bg-cyan-500/15 text-cyan-400 border-cyan-500/30" };
    case "reworking":
      return {
        label: "Reworking",
        className: "bg-orange-500/15 text-orange-400 border-orange-500/30",
      };
    case "preparing-package":
      return {
        label: "Preparing Package",
        className: "bg-teal-500/15 text-teal-400 border-teal-500/30",
      };
    case "creating-pr":
      return {
        label: "Creating PR",
        className: "bg-indigo-500/15 text-indigo-400 border-indigo-500/30",
      };
    case "resolving-conflicts":
      return {
        label: "Resolving",
        className: "bg-orange-500/15 text-orange-400 border-orange-500/30",
      };
    case "paused":
      return { label: "Paused", className: "bg-amber-500/15 text-amber-400 border-amber-500/30" };
    case "complete":
      return { label: "Complete", className: "bg-success/15 text-success border-success/30" };
    case "failed":
      return { label: "Failed", className: "bg-failure/15 text-failure border-failure/30" };
  }
}

interface KanbanCardProps {
  task: KanbanTask;
  /** Opens the ticket. Takes the task so the board can pass one stable handler to every card. */
  onClick: (task: KanbanTask) => void;
  isDragOverlay?: boolean;
  buildPhase?: BuildPhase;
  /** Name of the environment linked to this task, when one is known. */
  environmentName?: string;
  environmentId?: string;
  /** Status of that environment; `error` paints its name red. */
  environmentStatus?: EnvironmentStatus;
  setupApprovalRequired?: boolean;
  canClearStatus?: boolean;
  onClearStatus?: (task: KanbanTask) => void;
  /** "Run graph…" with this ticket as the graph's input (item 214). */
  onRunGraph?: (task: KanbanTask) => void;
  /**
   * The command node this ticket is a copy from, on a leaf's board
   * (docs/architecture/tickets.md, "Sync across machines").
   */
  syncedFrom?: string;
  /**
   * On a leaf board a command node syncs: the command node's name, offering
   * Share for a ticket made here before sync began.
   */
  shareWith?: string;
  onShare?: (task: KanbanTask) => void;
  /** Build on the card and its right-click menu opens the build launcher for this ticket. */
  onBuild?: (task: KanbanTask) => void;
  /** Delete… on the card's right-click menu: the board confirms before deleting. */
  onDelete?: (task: KanbanTask) => void;
}

/**
 * A ticket the board shows while the backend creates it. Its id is
 * temporary, so the card offers nothing that would send it anywhere: no
 * open, drag, menu or link. The board swaps in the real card when the create
 * answers.
 */
export function KanbanPendingCard({ task }: { task: KanbanTask }) {
  const blurb = task.sections.summary ?? task.sections.problem ?? task.sections.context ?? "";
  return (
    <div
      data-testid="kanban-card-pending"
      aria-busy="true"
      className="relative overflow-hidden rounded-lg border border-dashed border-border bg-card/70 p-3 pl-4"
    >
      <span
        aria-hidden="true"
        className={cn(
          "absolute inset-y-0 left-0 w-[3px] opacity-60",
          ticketStatuses[task.status].accent,
        )}
      />
      <div className="min-w-0 flex-1 pb-8">
        <h4 className="truncate text-sm font-medium text-foreground/80">{task.title}</h4>
        {blurb && <p className="mt-1 text-xs text-muted-foreground line-clamp-2">{blurb}</p>}
      </div>
      <span className="absolute bottom-3 left-4 text-[11px] leading-4 text-muted-foreground/70">
        Saving…
      </span>
    </div>
  );
}

/** Whether a ticket's build still holds it: the ticket dialog's Build… is off until it ends. */
export function isKanbanBuildRunning(phase: BuildPhase | undefined): boolean {
  return phase !== undefined && phase !== "complete" && phase !== "failed";
}

type PipelineMap = ReadonlyMap<string, BuildPipeline>;

/** Per pipeline-map identity: each task's newest pipeline, built once for every card. */
const newestPipelineIndex = new WeakMap<PipelineMap, ReadonlyMap<string, BuildPipeline>>();

/**
 * Each task's newest pipeline (the last of equal `createdAt` in map order).
 * Every card's selector runs on every pipeline write; without the shared index
 * each one scanned every pipeline, O(cards x pipelines) per write.
 */
function newestPipelineByTask(pipelines: PipelineMap): ReadonlyMap<string, BuildPipeline> {
  let index = newestPipelineIndex.get(pipelines);
  if (!index) {
    const newest = new Map<string, BuildPipeline>();
    for (const candidate of pipelines.values()) {
      const current = newest.get(candidate.taskId);
      if (!current || candidate.createdAt >= current.createdAt) {
        newest.set(candidate.taskId, candidate);
      }
    }
    index = newest;
    newestPipelineIndex.set(pipelines, index);
  }
  return index;
}

/**
 * A board card re-renders only when its own props change (ui-performance
 * 3002, IN-6d). A board reload delivers every ticket as a fresh object, so the
 * ticket is compared structurally; handlers are compared by reference and the
 * board passes stable ones.
 */
export const kanbanCardPropsEqual = rowPropsEqual<KanbanCardProps>("task");

export function useTicketPipeline(task: KanbanTask) {
  return useBuildPipelineStore((s) => {
    const linked = task.buildPipelineId ? s.pipelines.get(task.buildPipelineId) : undefined;
    if (linked?.taskId === task.id) return linked;
    return newestPipelineByTask(s.pipelines).get(task.id);
  });
}

export const KanbanCard = memo(function KanbanCard({
  task,
  onClick,
  isDragOverlay,
  buildPhase: fallbackBuildPhase,
  environmentName,
  environmentId,
  environmentStatus,
  setupApprovalRequired,
  canClearStatus,
  onClearStatus,
  onRunGraph,
  syncedFrom,
  shareWith,
  onShare,
  onBuild,
  onDelete,
}: KanbanCardProps) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: task.id,
    data: { type: "task", task },
  });

  const wasDraggingRef = useRef(false);

  useEffect(() => {
    if (isDragging) {
      wasDraggingRef.current = true;
    } else if (wasDraggingRef.current) {
      // Reset after a short delay so the synchronous click event
      // on mouseup can still see the flag before it's cleared
      const timer = setTimeout(() => {
        wasDraggingRef.current = false;
      }, 100);
      return () => clearTimeout(timer);
    }
  }, [isDragging]);

  const handleClick = () => {
    if (wasDraggingRef.current) {
      wasDraggingRef.current = false;
      return;
    }
    onClick(task);
  };

  const style = transform
    ? { transform: `translate(${transform.x}px, ${transform.y}px)` }
    : undefined;

  const pipeline = useTicketPipeline(task);
  const buildStart = useKanbanStore((s) => s.buildStarts.get(task.id));
  const buildStarting = buildStart?.status === "starting";
  const setupError = buildStarting ? undefined : pipelineSetupError(pipeline);
  const linkedEnvironmentId = environmentId ?? task.environmentId;
  const namedSetupError =
    environmentName && linkedEnvironmentId && pipeline?.environmentId === linkedEnvironmentId
      ? setupError
      : undefined;
  const environmentError = buildStarting
    ? undefined
    : (namedSetupError ?? kanbanEnvironmentError({ environmentStatus, setupApprovalRequired }));
  const launchError =
    buildStart?.status === "failed" ? buildStart.error : namedSetupError ? undefined : setupError;
  const showClearStatus = canClearStatus && !buildStarting;
  const buildPhase = pipeline?.phase ?? fallbackBuildPhase;
  const pushesOnly = pipeline?.delivery?.policy === "push-no-pr";
  const laterLabel = pipeline && laterPhaseLabel(pipeline, pipeline.phase, "now");
  const phaseDisplay = buildPhase
    ? buildPhase === "creating-pr" && pushesOnly
      ? { ...getBuildPhaseDisplay(buildPhase), label: "Pushing" }
      : { ...getBuildPhaseDisplay(buildPhase), ...(laterLabel ? { label: laterLabel } : {}) }
    : null;
  const isActivelyBuilding = buildPhase ? isActiveBuildPhase(buildPhase) : false;
  const commentCount = kanbanCommentCount(task);
  const labels = task.labels ?? [];
  const { sections } = task;
  // The first prose section, not the description mirror, which for a
  // structured ticket starts with section headings.
  const blurb = sections.summary ?? sections.problem ?? sections.context ?? "";
  const criteria = sections.acceptanceCriteria ?? [];
  const tally = acceptanceCriteriaTally(criteria);
  const showTally = criteria.length > 0 && tally.unchecked < criteria.length;
  // Work for this ticket on another machine (docs/architecture/tickets.md, "Sync across machines").
  const remoteWork = task.sync?.work;
  // A copy of a command node's ticket; one still waiting for it is not yet.
  const copyFrom = task.sync?.replica && !task.sync.replica.pendingCreate ? syncedFrom : undefined;
  const canShare = Boolean(onShare && shareWith && !task.sync?.replica);
  const hasFooter =
    commentCount > 0 ||
    !!environmentName ||
    !!environmentError ||
    !!launchError ||
    showTally ||
    !!remoteWork ||
    !!copyFrom;
  const now = useMinuteClock();
  const lastUpdated = ticketCardTime(task, now);

  // Use the same content in the placeholder so wrapped titles, labels and actions
  // reserve exactly the height of the original card during a drag.
  const content = (
    <>
      {" "}
      <div className="min-w-0">
        <div className="mb-1 flex items-center justify-between gap-2">
          {task.ticketNumber && (
            <span className="truncate font-mono text-xs text-muted-foreground">
              {task.ticketNumber}
            </span>
          )}
          <TicketPriorityBadge priority={task.priority} />
        </div>
        <div className="flex items-start justify-between gap-2">
          <h4
            title={task.title}
            className="min-w-0 text-sm font-medium text-foreground line-clamp-2 [overflow-wrap:anywhere]"
          >
            {task.title}
          </h4>
          <div className="flex shrink-0 items-center gap-1">
            {!isDragOverlay && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Task actions for ${task.title}`}
                    className="-mr-1 -mt-0.5 size-6"
                    onClick={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                  >
                    <MoreHorizontal className="h-3.5 w-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  className="w-44"
                  onClick={(event) => event.stopPropagation()}
                  onPointerDown={(event) => event.stopPropagation()}
                >
                  <DropdownMenuItem onSelect={() => onClick(task)}>
                    <SquareArrowOutUpRight className="h-4 w-4" />
                    Open task
                  </DropdownMenuItem>
                  {onRunGraph && (
                    <DropdownMenuItem onSelect={() => onRunGraph(task)}>
                      <Network className="h-4 w-4" />
                      Run graph…
                    </DropdownMenuItem>
                  )}
                  {showClearStatus && (
                    <DropdownMenuItem onSelect={() => onClearStatus?.(task)}>
                      <RotateCcw className="h-4 w-4" />
                      Clear status
                    </DropdownMenuItem>
                  )}
                  {canShare && (
                    <DropdownMenuItem onSelect={() => onShare?.(task)}>
                      <Share2 className="h-4 w-4" />
                      Share with {shareWith}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>
        {phaseDisplay && (
          <span
            className={cn(
              "mt-1 inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide leading-none",
              phaseDisplay.className,
              isActivelyBuilding && "animate-pulse",
            )}
          >
            {phaseDisplay.label}
          </span>
        )}
        {blurb && (
          <p className="mt-1 text-xs text-muted-foreground line-clamp-2 [overflow-wrap:anywhere]">
            {blurb}
          </p>
        )}
        <CardLabels labels={labels} />
        {hasFooter && (
          <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
            {showTally && (
              <span
                data-testid="kanban-card-criteria"
                className={cn(
                  "flex shrink-0 items-center gap-1",
                  tally.failed > 0 && "text-failure",
                )}
                title={`${tally.passed} passed, ${tally.failed} failed, ${tally["not-checked"]} not checked, ${tally.unchecked} not verified yet`}
              >
                <CheckCircle2 className="h-3 w-3" />
                <span>
                  {tally.passed}/{criteria.length}
                </span>
              </span>
            )}
            {commentCount > 0 && (
              <span className="flex shrink-0 items-center gap-1">
                <MessageSquare className="h-3 w-3" />
                <span>{commentCount}</span>
              </span>
            )}
            {copyFrom && (
              <span
                data-testid="kanban-card-synced-from"
                className="flex min-w-0 shrink items-center gap-1"
                title={`A copy of a ticket on ${copyFrom}'s board; changes here go back to it`}
              >
                <Link2 className="h-3 w-3 shrink-0" />
                <span className="truncate">{copyFrom}</span>
              </span>
            )}
            {remoteWork && (
              <span
                data-testid="kanban-card-runs-on"
                className="flex min-w-0 shrink items-center gap-1 text-sky-400"
                title={`Its ${remoteWork.buildPipelineId ? "build" : "environment"} runs on ${remoteWork.nodeName ?? remoteWork.nodeId}`}
              >
                <Server className="h-3 w-3 shrink-0" />
                <span className="truncate">{remoteWork.nodeName ?? remoteWork.nodeId}</span>
              </span>
            )}
            {(environmentName || environmentError) && (
              <>
                {commentCount > 0 && (
                  <span aria-hidden="true" className="text-border">
                    |
                  </span>
                )}
                <span
                  data-testid="kanban-card-environment"
                  data-environment-error={environmentError ? "true" : undefined}
                  className={cn(
                    "truncate font-mono text-[11px]",
                    environmentError ? "font-medium text-failure" : "text-muted-foreground/80",
                  )}
                  title={
                    environmentError
                      ? `${environmentName ?? "Environment"}: ${environmentError}`
                      : environmentName
                  }
                >
                  {environmentName ?? "Environment failed"}
                </span>
              </>
            )}
            {launchError && (
              <span
                data-testid={
                  environmentName || environmentError
                    ? "kanban-card-build-error"
                    : "kanban-card-environment"
                }
                data-environment-error="true"
                className="shrink-0 truncate font-mono text-[11px] font-medium text-failure"
                title={`Environment: ${launchError}`}
              >
                Environment failed
              </span>
            )}
          </div>
        )}
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-end gap-1.5">
        {lastUpdated && (
          <time
            data-testid="kanban-card-updated-at"
            dateTime={lastUpdated.dateTime}
            title={lastUpdated.title}
            className="mr-auto min-w-0 text-[11px] leading-4 text-muted-foreground/70"
          >
            {lastUpdated.text}
          </time>
        )}
        {!isDragOverlay && (
          <div className="flex items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={(event) => {
                event.stopPropagation();
                onClick(task);
              }}
              onPointerDown={(event) => event.stopPropagation()}
            >
              Open
            </Button>
            {onBuild && (
              <TicketBuildButton
                title={task.title}
                busy={buildStarting || isKanbanBuildRunning(buildPhase)}
                onBuild={() => onBuild(task)}
              />
            )}
          </div>
        )}
      </div>
    </>
  );

  // While the card is being dragged the overlay copy follows the pointer, so
  // the original stays put and renders as a dashed drop target. It deliberately
  // does not take `style`: the transform belongs to the overlay, and applying it
  // here would drag the outline along too.
  if (isDragging && !isDragOverlay) {
    return (
      <div
        ref={setNodeRef}
        data-testid="kanban-card-drop-placeholder"
        className="rounded-lg border border-dashed border-primary/60 bg-primary/5"
        aria-hidden="true"
      >
        <div inert className="invisible p-3 pl-4">
          {content}
        </div>
      </div>
    );
  }

  const card = (
    <div
      ref={setNodeRef}
      style={style}
      data-testid="kanban-card"
      className={cn(
        "group relative overflow-hidden rounded-lg border bg-card p-3 pl-4",
        "cursor-grab active:cursor-grabbing",
        "transition-[border-color,background-color]",
        "border-border hover:border-primary/50 hover:bg-accent/20",
        isDragOverlay && "rotate-1 border-primary/60 shadow-2xl shadow-black/50",
      )}
      {...attributes}
      {...listeners}
      onClick={handleClick}
    >
      <span
        aria-hidden="true"
        className={cn("absolute inset-y-0 left-0 w-[3px]", ticketStatuses[task.status].accent)}
      />
      {content}
    </div>
  );

  return (
    <TicketContextMenu
      ticketLabel={task.title}
      disabled={isDragOverlay}
      onOpen={() => onClick(task)}
      onBuild={onBuild ? () => onBuild(task) : undefined}
      buildDisabledReason={
        buildStarting
          ? "This ticket's build is starting"
          : isKanbanBuildRunning(buildPhase)
            ? "A build of this ticket is still running"
            : undefined
      }
      onDelete={onDelete ? () => onDelete(task) : undefined}
      extraItems={
        <>
          {onRunGraph && (
            <ContextMenuItem onSelect={() => onRunGraph(task)}>
              <Network className="h-4 w-4" />
              Run graph…
            </ContextMenuItem>
          )}
          {showClearStatus && (
            <ContextMenuItem onSelect={() => onClearStatus?.(task)}>
              <RotateCcw className="h-4 w-4" />
              Clear status
            </ContextMenuItem>
          )}
          {canShare && (
            <ContextMenuItem onSelect={() => onShare?.(task)}>
              <Share2 className="h-4 w-4" />
              Share with {shareWith}
            </ContextMenuItem>
          )}
        </>
      }
    >
      {card}
    </TicketContextMenu>
  );
}, kanbanCardPropsEqual);
