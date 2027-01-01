import { useContext, useId, useRef, type ReactNode, type Ref } from "react";
import type { DraggableAttributes, DraggableSyntheticListeners } from "@dnd-kit/core";
import {
  ChevronRight,
  Copy,
  FolderInput,
  FolderMinus,
  LayoutGrid,
  MessagesSquare,
  Plus,
  Settings2,
  Trash2,
} from "lucide-react";
import type { CoordinatorActivityState } from "@orkestrator/protocol/coordinator-activity";
import { GithubIcon } from "@/components/icons/GithubIcon";
import {
  CoordinatorActivityIcon,
  coordinatorActivityLabel,
} from "@/components/projects/CoordinatorActivityIcon";
import { Button } from "@/components/ui/button";
import { preloadCreateEnvironmentDialog } from "@/components/environments/LazyCreateEnvironmentFlowDialog";
import { environmentCountText } from "@/lib/federation/aggregate";
import { intentPreloadHandlers } from "@/lib/idle-preload";
import { CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { HoverTooltipContent, useHoverTooltip } from "@/components/ui/hover-tooltip";
import { RepositoryMemberContext } from "@/contexts/RepositoryMemberContext";
import { cn } from "@/lib/utils";

const newEnvironmentIntent = intentPreloadHandlers(preloadCreateEnvironmentDialog);

/** What a project's context menu can do. Optional entries appear only where they apply. */
export interface ProjectMenuActions {
  openBoard: () => void;
  openGithub?: () => void;
  openSettings: () => void;
  newEnvironment: () => void;
  /** Copies the project to another machine; present only when there is one. */
  copyToMachine?: () => void;
  /** Opens the folder composer; omitted where folders are not arranged. */
  addToFolder?: () => void;
  /** Lifts the project back out to the root level; omitted when it has no folder. */
  removeFromFolder?: () => void;
  deleteProject: () => void;
}

/** What the project header's hover card says. */
export interface ProjectCardDetails {
  /** The repository: its Git URL, or another machine's `host/owner/name` hint. */
  repository?: string;
  /** Where the checkout is: its path, or another machine's checkout folder name. */
  path?: string;
  environmentCount: number;
  /** How many of them show the turning ring. */
  activeCount: number;
  runningCount: number;
  /** What a click on the header opens. */
  openHint: string;
}

/**
 * The header of a project in the single-machine sidebar: the drag handle and
 * name, the active and total environments, the hover card, the context menu, the project
 * home's activity, the "+" button and the chevron. `SortableProjectGroup`
 * supplies the facts and actions. The multi-machine list has repository
 * headings instead (`RepositoryEnvironmentList`).
 */
export function ProjectGroupHeader({
  projectName,
  accessibleLabel,
  label,
  labelClassName,
  icon,
  card,
  highlighted,
  ariaCurrent,
  sortable,
  dragAttributes,
  dragListeners,
  rowRef,
  isCollapsed,
  onOpen,
  menu,
  writable,
  homeActivity,
  coordinatorActivity = null,
  newEnvironment,
}: {
  projectName: string;
  accessibleLabel?: string;
  label: string;
  labelClassName?: string;
  /** The machine home or project icon before the name. */
  icon?: ReactNode;
  card: ProjectCardDetails;
  /** Selected, or revealed by the project search. */
  highlighted: boolean;
  ariaCurrent: "page" | "true" | undefined;
  sortable: boolean;
  dragAttributes?: DraggableAttributes;
  dragListeners?: DraggableSyntheticListeners;
  rowRef?: Ref<HTMLDivElement>;
  isCollapsed: boolean;
  onOpen: () => void;
  menu: ProjectMenuActions;
  /** The owning machine accepts writes; settings, creation, copy and delete need it. */
  writable: boolean;
  homeActivity?: ReactNode;
  /**
   * The project's coordinator activity, ringed around the leading icon the way
   * an environment row rings its dot. A project with no leading icon shows the
   * coordinator's own icon there while it is active.
   */
  coordinatorActivity?: CoordinatorActivityState | null;
  newEnvironment: { label: string; title: string };
}) {
  // Anchor after the whole row so the hover card leaves its home activity and
  // other header actions clickable.
  const anchorRef = useRef<HTMLSpanElement>(null);
  const tooltip = useHoverTooltip();
  const leadingIcon =
    icon ??
    (coordinatorActivity ? (
      <MessagesSquare aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
    ) : null);
  const coordinatorLabel = coordinatorActivityLabel(coordinatorActivity);
  const coordinatorDescriptionId = useId();
  const count = environmentCountText({ active: card.activeCount, total: card.environmentCount });
  const countDescriptionId = useId();
  const repositoryMember = useContext(RepositoryMemberContext);
  const activityIcon = leadingIcon && (
    <CoordinatorActivityIcon state={coordinatorActivity}>{leadingIcon}</CoordinatorActivityIcon>
  );
  return (
    <div
      ref={rowRef}
      className={cn(
        "relative mx-1 flex items-center group/project rounded-lg border border-transparent transition-colors",
        highlighted
          ? "bg-linear-to-r from-selected to-selected-edge text-selected-foreground"
          : "hover:bg-hover",
      )}
    >
      <span ref={anchorRef} aria-hidden="true" className="pointer-events-none absolute inset-0" />
      <ContextMenu>
        <ContextMenuTrigger className="contents">
          <button
            {...(sortable ? dragAttributes : {})}
            {...(sortable ? dragListeners : {})}
            type="button"
            aria-current={ariaCurrent}
            aria-label={accessibleLabel}
            // Joined with the drag instructions dnd-kit describes the handle with.
            aria-describedby={
              [
                card.environmentCount > 0 ? countDescriptionId : undefined,
                sortable ? dragAttributes?.["aria-describedby"] : undefined,
                coordinatorLabel ? coordinatorDescriptionId : undefined,
              ]
                .filter(Boolean)
                .join(" ") || undefined
            }
            className={cn(
              "flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm text-foreground",
              sortable && "cursor-grab active:cursor-grabbing",
              // The label starts 8 px past a 14 px icon centred in the slot
              // below, whether or not there is an icon: a coordinator's icon
              // appearing on a row without one must not move the text.
              repositoryMember && "relative pl-[39px]",
            )}
            onClick={(event) => {
              event.stopPropagation();
              onOpen();
            }}
            onMouseEnter={tooltip.show}
            onMouseLeave={tooltip.hide}
            onFocus={tooltip.show}
            onBlur={tooltip.hide}
          >
            {repositoryMember && activityIcon ? (
              // As wide as the group's 32 px icon and at the same left edge, so
              // the two share a centre line.
              <span className="absolute inset-y-0 left-2 flex w-8 items-center justify-center">
                {activityIcon}
              </span>
            ) : (
              activityIcon
            )}
            <span className={cn("truncate font-medium", labelClassName)}>{label}</span>
            {card.environmentCount > 0 && (
              // Said in words by the description below; "8/19" is read badly.
              <span
                aria-hidden="true"
                className="flex h-4 min-w-[16px] shrink-0 items-center justify-center rounded-md bg-white/[0.07] px-1 text-[10px] text-zinc-300"
              >
                {count.ratio}
              </span>
            )}
          </button>
        </ContextMenuTrigger>
        <HoverTooltipContent
          anchorRef={anchorRef}
          open={tooltip.open}
          side="right"
          align="center"
          onMouseEnter={tooltip.show}
          onMouseLeave={tooltip.hide}
        >
          {card.repository && <p className="font-mono text-xs">{card.repository}</p>}
          {card.path && <p className="text-xs text-muted-foreground">{card.path}</p>}
          <p className="text-xs text-muted-foreground mt-1">
            {count.spoken}
            {card.runningCount > 0 && ` (${card.runningCount} running)`}
          </p>
          {coordinatorLabel && <p className="text-xs text-muted-foreground">{coordinatorLabel}</p>}
          <p className="text-xs text-muted-foreground">{card.openHint}</p>
        </HoverTooltipContent>
        <ContextMenuContent>
          <ContextMenuItem onClick={menu.openBoard}>
            <LayoutGrid className="h-4 w-4 mr-2" />
            Open board
          </ContextMenuItem>
          {menu.openGithub && (
            <ContextMenuItem onClick={menu.openGithub}>
              <GithubIcon className="h-4 w-4 mr-2" />
              Open repo on GitHub
            </ContextMenuItem>
          )}
          <ContextMenuSeparator />
          <ContextMenuItem disabled={!writable} onClick={menu.openSettings}>
            <Settings2 className="h-4 w-4 mr-2" />
            Repository settings
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem
            disabled={!writable}
            onClick={menu.newEnvironment}
            {...newEnvironmentIntent}
          >
            <Plus className="h-4 w-4 mr-2" />
            New environment
          </ContextMenuItem>
          {menu.copyToMachine && (
            <ContextMenuItem disabled={!writable} onClick={menu.copyToMachine}>
              <Copy className="h-4 w-4 mr-2" />
              Copy to Machine…
            </ContextMenuItem>
          )}
          {menu.addToFolder && (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem onClick={menu.addToFolder}>
                <FolderInput className="h-4 w-4 mr-2" />
                Add to Folder
              </ContextMenuItem>
              {menu.removeFromFolder && (
                <ContextMenuItem onClick={menu.removeFromFolder}>
                  <FolderMinus className="h-4 w-4 mr-2" />
                  Remove from Folder
                </ContextMenuItem>
              )}
            </>
          )}
          <ContextMenuSeparator />
          <ContextMenuItem variant="destructive" disabled={!writable} onClick={menu.deleteProject}>
            <Trash2 className="h-4 w-4 mr-2" />
            Delete project
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>

      {card.environmentCount > 0 && (
        <span id={countDescriptionId} className="sr-only">
          {count.spoken}
        </span>
      )}
      {coordinatorLabel && (
        <span id={coordinatorDescriptionId} className="sr-only">
          {coordinatorLabel}
        </span>
      )}
      {homeActivity}

      {/* Visible on compact layouts and revealed on desktop hover. */}
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="h-6 w-6 text-muted-foreground opacity-100 transition-opacity hover:text-foreground md:opacity-0 md:group-hover/project:opacity-100 md:focus-visible:opacity-100"
        disabled={!writable}
        onClick={(event) => {
          event.stopPropagation();
          event.currentTarget.blur();
          menu.newEnvironment();
        }}
        {...newEnvironmentIntent}
        aria-label={newEnvironment.label}
        title={newEnvironment.title}
      >
        <Plus className="h-3.5 w-3.5" />
      </Button>
      {/* The name is also the drag handle, and dnd-kit's keyboard sensor owns
          Enter and Space there. This chevron carries no drag listeners, so it
          is the control a keyboard user can actually expand the project with —
          and it needs its own label, because nothing inside it is text. It
          sits last, as on folder and repository headings. */}
      <CollapsibleTrigger
        className="shrink-0 rounded-md p-1 transition-colors hover:bg-white/[0.07]"
        aria-label={
          isCollapsed ? `Expand project ${projectName}` : `Collapse project ${projectName}`
        }
        onClick={(event) => event.stopPropagation()}
      >
        <ChevronRight
          aria-hidden="true"
          className={cn(
            "h-4 w-4 text-muted-foreground transition-transform duration-200",
            !isCollapsed && "rotate-90",
          )}
        />
      </CollapsibleTrigger>
    </div>
  );
}
