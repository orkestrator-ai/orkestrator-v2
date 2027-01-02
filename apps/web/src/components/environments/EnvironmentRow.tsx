import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import { LazyDialogLoadingFallback, LazyLoadBoundary } from "@/components/LazyLoadBoundary";
import { toast } from "sonner";
import {
  Container,
  Copy,
  GitMerge,
  Laptop,
  Link2,
  Loader2,
  MailOpen,
  MoreVertical,
  PanelRight,
  Play,
  RotateCw,
  Settings2,
  Square,
  Trash2,
} from "lucide-react";
import type { ChangeProjection } from "@orkestrator/protocol/change-resources";
import {
  environmentDeletionStepLabel,
  type EnvironmentDeletionStep,
} from "@orkestrator/protocol/node-summaries";
import type { EnvironmentDiffStats } from "@orkestrator/protocol/diff-stats";
import { Checkbox } from "@/components/ui/checkbox";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { HoverTooltipContent, type useHoverTooltip } from "@/components/ui/hover-tooltip";
import { ChangeCountBadge } from "@/components/changes/ChangeCountBadge";
import { FreshnessIndicator } from "@/components/freshness/FreshnessIndicator";
import { MachineDot } from "@/components/federation/MachineDot";
import { RepositoryMemberContext } from "@/contexts/RepositoryMemberContext";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import {
  changeLabel,
  changeReason,
  formatFileCount,
  formatLineCount,
  projectionTitle,
} from "@/lib/changes/labels";
import { useElapsedTimer } from "@/hooks/useElapsedTimer";
import { formatElapsed } from "@/lib/format-elapsed";
import { writeText } from "@/lib/native/clipboard";
import { useSidebarActionStore } from "@/stores/sidebarActionStore";
import {
  dismissEnvironmentCreateNotice,
  useEnvironmentCreateStore,
} from "@/stores/environmentCreateStore";
import { cn } from "@/lib/utils";
import { useSelectOnPress } from "@/lib/select-on-press";
import type { FreshnessNotice } from "@/lib/view-freshness";
import type { EnvironmentType } from "@/types";
import type { AgentSummarySource } from "./EnvironmentAgentSummary";
import { EnvironmentAttentionLine } from "./EnvironmentAttentionLine";
import { EnvironmentDeleteDialog } from "./EnvironmentDeleteDialog";
import { EnvironmentNameIcons } from "./EnvironmentNameIcons";
import { EnvironmentNameShimmer, EnvironmentNameSignalMarker } from "./EnvironmentNameShimmer";
import { EnvironmentStatusMarker } from "./EnvironmentStatusMarker";
import { EnvironmentTooltipBody, type EnvironmentTooltipDetails } from "./EnvironmentTooltipBody";
import { UnreadBellIcon } from "./UnreadBellIcon";
import {
  armRowDeleteShortcut,
  DELETE_ROW_KEYSHORTCUTS,
  isDeleteRowChord,
} from "./row-delete-shortcut";
import {
  environmentRowModel,
  type EnvironmentRowFacts,
  type EnvironmentRowModel,
  type EnvironmentRowOpening,
} from "./environment-row-model";

// Shown only once Restart is chosen, so it loads then (startup closure, WEB-9),
// with the shell features the window has normally warmed by that time.
const LazyRestartBackendDialog = lazyWithPreload(
  async () => (await import("@/components/layout/shell-features")).RestartBackendDialog,
);

/** Below this width the row shows an explicit actions button; a right-click
 *  context menu is not reachable on touch. Matches Tailwind's `md` breakpoint. */
export const MOBILE_MEDIA_QUERY = "(max-width: 767px)";

/**
 * One entry in the environment action list. The same list drives both the
 * desktop context menu and the mobile actions dropdown, so an action added
 * here cannot be missing from one surface.
 */
export type EnvironmentMenuItem =
  | { key: string; separator: true }
  | {
      key: string;
      separator?: undefined;
      label: string;
      icon: ReactNode;
      onSelect: () => void;
      disabled?: boolean;
      variant?: "destructive";
    };

type MenuItemComponent = ComponentType<{
  children?: ReactNode;
  variant?: "default" | "destructive";
  disabled?: boolean;
  /** Radix only fires `onSelect` when the item is enabled; a plain `onClick`
   *  would still run on a disabled item wherever CSS is not applied. */
  onSelect?: () => void;
}>;

type MenuSeparatorComponent = ComponentType<Record<never, never>>;

/** Renders `items` with whichever menu primitive the calling surface uses. */
export function EnvironmentMenuItems({
  items,
  Item,
  Separator,
}: {
  items: EnvironmentMenuItem[];
  Item: MenuItemComponent;
  Separator: MenuSeparatorComponent;
}) {
  return (
    <>
      {items.map((item) =>
        item.separator ? (
          <Separator key={item.key} />
        ) : (
          <Item
            key={item.key}
            variant={item.variant}
            disabled={item.disabled}
            onSelect={item.onSelect}
          >
            {item.icon}
            {item.label}
          </Item>
        ),
      )}
    </>
  );
}

const APPROXIMATE_MARK = /^[~≥≤]/;

/**
 * The row badge for the environment's `environment-net` projection. Shown
 * only when the backend says so; a stale or partial projection keeps the
 * row's muted `~` idiom (unless the counts already carry their own mark) and
 * explains itself in the tooltip.
 */
export function EnvironmentChangeBadge({ projection }: { projection: ChangeProjection }) {
  if (!projection.badge.visible) return null;
  const marked =
    APPROXIMATE_MARK.test(formatLineCount("+", projection.counters.additions)) ||
    APPROXIMATE_MARK.test(formatLineCount("-", projection.counters.deletions));
  const approximate =
    (projection.state === "partial" || projection.state === "stale") &&
    projection.badge.mode === "counts" &&
    !marked;
  return (
    <span
      data-testid="environment-change-badge"
      data-measurement-id={projection.measurementId ?? ""}
      data-change-state={projection.state}
      title={projectionTitle(projection)}
      className="ml-1 flex shrink-0 items-center gap-1 font-mono text-[10px] tabular-nums"
    >
      {approximate && (
        <span className="text-muted-foreground" aria-hidden="true">
          ~
        </span>
      )}
      <ChangeCountBadge projection={projection} testId="environment-change-counts" />
    </span>
  );
}

/** Hover-card detail for the same projection: files, counts and every backend reason. */
export function EnvironmentChangeSummary({ projection }: { projection: ChangeProjection }) {
  if (!projection.badge.visible) return null;
  const plus = formatLineCount("+", projection.counters.additions);
  const minus = formatLineCount("-", projection.counters.deletions);
  return (
    <div
      className="border-t border-border/50 pt-1 mt-1"
      data-testid="environment-change-summary"
      data-measurement-id={projection.measurementId ?? ""}
    >
      <p className="text-xs text-muted-foreground">
        {changeLabel(projection.labelKey, projection.labelArgs)}:{" "}
        {formatFileCount(projection.counters.changedFiles)} changed
      </p>
      {projection.reasonKeys.map((reason) => (
        <p key={reason} className="text-xs text-muted-foreground">
          {changeReason(reason)}
        </p>
      ))}
      {projection.badge.mode === "counts" && (plus || minus) && (
        <div className="flex items-center gap-2 font-mono text-xs tabular-nums">
          {plus && <span className="text-success">{plus} added</span>}
          {minus && <span className="text-failure">{minus} removed</span>}
        </div>
      )}
    </div>
  );
}

/**
 * What the row says about uncommitted changes: the backend's projection, or,
 * from a backend that answers none, the legacy diff-stat mirror.
 */
export type EnvironmentRowChanges =
  | { kind: "projection"; projection: ChangeProjection }
  | { kind: "legacy"; stats: EnvironmentDiffStats; freshness: FreshnessNotice | null };

function hasLegacyChanges(stats: EnvironmentDiffStats): boolean {
  return stats.additions > 0 || stats.deletions > 0 || stats.filesChanged > 0;
}

function RowChangeBadge({ changes }: { changes: EnvironmentRowChanges }) {
  if (changes.kind === "projection")
    return <EnvironmentChangeBadge projection={changes.projection} />;
  const { stats, freshness } = changes;
  if (!hasLegacyChanges(stats)) return null;
  return (
    <span
      className="ml-1 flex shrink-0 items-center gap-1 font-mono text-[10px] tabular-nums"
      data-testid="environment-diff-stats"
    >
      {freshness && <FreshnessIndicator notice={freshness} />}
      {/* The scan stopped before reading every untracked file, so these are a
          lower bound rather than an exact count. */}
      {stats.truncated && (
        <span className="text-muted-foreground" aria-hidden="true">
          ~
        </span>
      )}
      {stats.additions > 0 && <span className="text-success">+{stats.additions}</span>}
      {stats.deletions > 0 && <span className="text-failure">-{stats.deletions}</span>}
      {stats.additions === 0 && stats.deletions === 0 && stats.filesChanged > 0 && (
        <span className="text-muted-foreground">{stats.filesChanged}F</span>
      )}
    </span>
  );
}

function RowChangeSummary({ changes }: { changes: EnvironmentRowChanges }) {
  if (changes.kind === "projection") {
    return <EnvironmentChangeSummary projection={changes.projection} />;
  }
  const { stats, freshness } = changes;
  if (!hasLegacyChanges(stats)) return null;
  return (
    <div className="border-t border-border/50 pt-1 mt-1">
      <p className="text-xs text-muted-foreground">
        {stats.filesChanged} file{stats.filesChanged !== 1 ? "s" : ""} changed
      </p>
      {stats.truncated && (
        <p className="text-xs text-muted-foreground">
          Line counts are approximate: too many untracked files to count them all.
        </p>
      )}
      {freshness && (
        <p className="text-xs text-amber-600 dark:text-amber-400">{freshness.detail}</p>
      )}
      <div className="flex items-center gap-2 font-mono text-xs tabular-nums">
        {stats.additions > 0 && <span className="text-success">+{stats.additions} added</span>}
        {stats.deletions > 0 && <span className="text-failure">-{stats.deletions} removed</span>}
      </div>
    </div>
  );
}

/** What a row can do. Optional entries appear only where they apply. */
export interface EnvironmentRowActions {
  /** "Open workspace": another machine's row opens that machine's workspace. */
  open?: () => void;
  /**
   * Present while the action bar's Merge PR button shows this environment's
   * PR as mergeable (green, no spinner); `disabled` mirrors whether the
   * dialog's merge option can be used.
   */
  mergePr?: { run: () => void; disabled: boolean };
  /** A machine-qualified link to the environment. */
  copyLink?: () => void;
  /** Clears the unread work the row shows now, but nothing that arrives later. */
  markRead: () => void;
  openSettings: () => void;
  /** Present when the environment publishes a host address. */
  copyAddress?: () => void;
  /** Present when the environment has an initial prompt this client can read. */
  copyInitialPrompt?: () => void;
  fork: (environmentType: EnvironmentType) => void;
  start: () => void;
  stop: () => void;
  restart: () => void;
  /** Runs the deletion once the row's confirmation is accepted. */
  confirmDelete: () => void;
}

function copyEnvironmentId(environmentId: string) {
  writeText(environmentId).then(
    () => toast.success("Copied environment ID", { description: environmentId }),
    () => toast.error("Failed to copy environment ID"),
  );
}

/** How long a delete runs before its row says so. */
export const SLOW_DELETE_NOTICE_MS = 2 * 60_000;

/** Tells apart a delete that is slow from a spinner that may never stop. */
function SlowDeleteNotice({
  since,
  step,
}: {
  since: string;
  step: EnvironmentDeletionStep | null;
}) {
  const { elapsedSeconds } = useElapsedTimer(true, undefined, Date.parse(since));
  // An unreadable start time gives NaN, which must hide the notice too.
  if (elapsedSeconds === null || !(elapsedSeconds * 1000 >= SLOW_DELETE_NOTICE_MS)) return null;
  const text = `Still deleting after ${formatElapsed(elapsedSeconds)}${
    step ? `: ${environmentDeletionStepLabel(step)}` : ""
  }`;
  return (
    <span className="truncate text-[11px] font-normal leading-4 text-zinc-500" title={text}>
      {text}
    </span>
  );
}

/** The row's action list, the same for every row; disabled states come from the model. */
export function environmentRowMenuItems(
  model: EnvironmentRowModel,
  actions: EnvironmentRowActions,
  requestDelete: () => void,
  requestRestart: () => void,
): EnvironmentMenuItem[] {
  const icon = "h-4 w-4 mr-2";
  return [
    ...(actions.open
      ? [
          {
            key: "open",
            label: "Open workspace",
            icon: <PanelRight className={icon} />,
            onSelect: actions.open,
          },
        ]
      : []),
    ...(actions.mergePr
      ? ([
          {
            key: "merge-pr",
            label: "Merge PR",
            icon: <GitMerge className={`${icon} text-green-500`} />,
            onSelect: actions.mergePr.run,
            disabled: actions.mergePr.disabled,
          },
          { key: "merge-pr-separator", separator: true },
        ] satisfies EnvironmentMenuItem[])
      : []),
    ...(model.bellLabel
      ? [
          {
            key: "mark-read",
            label: "Mark as read",
            icon: <MailOpen className={icon} />,
            onSelect: actions.markRead,
            disabled: model.menu.markReadDisabled,
          },
        ]
      : []),
    ...(actions.copyLink
      ? [
          {
            key: "copy-link",
            label: "Copy link",
            icon: <Link2 className={icon} />,
            onSelect: actions.copyLink,
          },
        ]
      : []),
    {
      key: "settings",
      label: "Settings",
      icon: <Settings2 className={icon} />,
      onSelect: actions.openSettings,
      disabled: model.menu.settingsDisabled,
    },
    {
      key: "copy-environment-id",
      label: "Copy environment ID",
      icon: <Copy className={icon} />,
      onSelect: () => copyEnvironmentId(model.environmentId),
    },
    ...(actions.copyAddress
      ? [
          {
            key: "copy-address",
            label: "Copy address",
            icon: <Copy className={icon} />,
            onSelect: actions.copyAddress,
          },
        ]
      : []),
    ...(actions.copyInitialPrompt
      ? [
          {
            key: "copy-initial-prompt",
            label: "Copy initial prompt",
            icon: <Copy className={icon} />,
            onSelect: actions.copyInitialPrompt,
          },
        ]
      : []),
    { key: "fork-separator", separator: true },
    {
      key: "fork-local",
      label: "Fork local",
      icon: <Laptop className={icon} />,
      onSelect: () => actions.fork("local"),
      disabled: model.menu.forkLocalDisabled,
    },
    {
      key: "fork-container",
      label: "Fork container",
      icon: <Container className={icon} />,
      onSelect: () => actions.fork("containerized"),
      disabled: model.menu.forkContainerDisabled,
    },
    { key: "backend-actions", separator: true },
    ...(!model.isLocal
      ? [
          {
            key: "power",
            label: model.isRunning ? "Stop" : "Start",
            icon: model.isRunning ? <Square className={icon} /> : <Play className={icon} />,
            onSelect: model.isRunning ? actions.stop : actions.start,
            disabled: model.menu.powerDisabled,
          },
        ]
      : []),
    {
      key: "restart",
      label: "Restart backend…",
      icon: <RotateCw className={icon} />,
      onSelect: requestRestart,
      disabled: model.menu.restartDisabled,
    },
    { key: "delete-separator", separator: true },
    {
      key: "delete",
      label: model.deleteFailureText ? "Retry delete" : "Delete",
      icon: <Trash2 className={icon} />,
      onSelect: requestDelete,
      disabled: model.menu.deleteDisabled,
      variant: "destructive",
    },
  ];
}

export interface EnvironmentRowProps {
  facts: EnvironmentRowFacts;
  selected: boolean;
  /** Secondary line, e.g. the project name in the activity list. */
  subtitle?: string;
  /** The sidebar's multi-select; `id` is this row's id in it (`lib/sidebar-selection.ts`). */
  multiSelect?: { id: string; active: boolean; checked: boolean; onToggle: () => void };
  /**
   * Click or Enter/Space on the row, or a click on its failure line. `opening`
   * is the unread work to bring to the front once the environment is shown.
   */
  onActivate: (
    modifiers: { shiftKey: boolean; metaKey: boolean },
    opening: EnvironmentRowOpening | null,
  ) => void;
  actions: EnvironmentRowActions;
  changes: EnvironmentRowChanges | null;
  /** The adapter owns it, so it can read details only while the card is open. */
  tooltip: ReturnType<typeof useHoverTooltip>;
  tooltipDetails: EnvironmentTooltipDetails;
  onDeleteOpenChange?: (open: boolean) => void;
  agentSummary: ReactNode;
  /**
   * Where the attention line reads what a waiting agent waits on: the owning
   * machine's agent registry, or `null` while that machine is unreachable.
   */
  attentionSource: AgentSummarySource | null;
  /**
   * Opens the tab holding the request the attention line names (`null`: no tab
   * is known, so the environment itself).
   */
  onOpenAttention: (tabId: string | null, interactionId?: string) => void;
  /** Extra notes for the delete confirmation, rendered while it is open. */
  deleteNotice?: (open: boolean) => ReactNode;
  /**
   * The pointer rests on or presses the row: the user may be about to open it.
   * Only reads ahead (the pane layout); never changes what is shown.
   */
  onIntent?: () => void;
}

/** An enclosing surface can dismiss itself when a row opens its environment. */
export const EnvironmentRowActivationContext = createContext<(() => void) | null>(null);

/**
 * One environment row, for this window's machine and every other machine
 * alike. Everything it shows comes from `environmentRowModel(facts)`; the
 * adapters (`EnvironmentItem`, `RemoteEnvironmentItem`) only gather facts and
 * actions.
 */
export function EnvironmentRow({
  facts,
  selected,
  subtitle,
  multiSelect,
  onActivate,
  actions,
  changes,
  tooltip,
  tooltipDetails,
  onDeleteOpenChange,
  agentSummary,
  attentionSource,
  onOpenAttention,
  deleteNotice,
  onIntent,
}: EnvironmentRowProps) {
  const onOpened = useContext(EnvironmentRowActivationContext);
  const repositoryMember = useContext(RepositoryMemberContext);
  const pending = useSidebarActionStore((state) =>
    state.pending.has(multiSelect?.id ?? facts.environmentId),
  );
  const model = environmentRowModel({ ...facts, busy: facts.busy || pending });
  // A warning from this window's create, e.g. no GitHub access (ui-performance 2006, FB-6).
  const createNotice = useEnvironmentCreateStore((state) => state.notices.get(facts.environmentId));
  const [restartOpen, setRestartOpen] = useState(false);
  const [deleteOpen, setDeleteOpenState] = useState(false);
  const setDeleteOpen = (open: boolean) => {
    setDeleteOpenState(open);
    onDeleteOpenChange?.(open);
  };
  const intentTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(intentTimer.current), [facts.environmentId, onIntent]);
  const tooltipAnchorRef = useRef<HTMLDivElement>(null);
  // Touch devices have no right-click, so the actions live behind an explicit
  // button there. Gating on the query (rather than a `md:hidden` class) keeps
  // the trigger out of the accessibility tree and the DOM on desktop.
  const isMobile = useMediaQuery(MOBILE_MEDIA_QUERY);
  const nameId = useId();
  const signalDescriptionId = useId();
  const stateDescriptionId = useId();
  const changesDescriptionId = useId();
  const stateDescription = [
    model.bellLabel,
    facts.prState && `Pull request ${facts.prState}`,
    facts.autoMerge && "Auto-merge enabled",
    subtitle,
  ]
    .filter(Boolean)
    .join(". ");
  const multiSelectActive = multiSelect?.active === true;
  const menuItems = environmentRowMenuItems(
    model,
    actions.open && onOpened
      ? {
          ...actions,
          open: () => {
            actions.open?.();
            onOpened();
          },
        }
      : actions,
    () => setDeleteOpen(true),
    () => setRestartOpen(true),
  );

  // A multi-selection has its own bulk delete, so the chord never deletes just this row.
  const canRequestDelete = !model.menu.deleteDisabled && !multiSelectActive;
  const disarmDeleteShortcutRef = useRef<(() => void) | null>(null);
  const disarmDeleteShortcut = () => {
    disarmDeleteShortcutRef.current?.();
    disarmDeleteShortcutRef.current = null;
  };
  useEffect(() => {
    if (canRequestDelete) return;
    disarmDeleteShortcutRef.current?.();
    disarmDeleteShortcutRef.current = null;
  }, [canRequestDelete]);
  useEffect(() => () => disarmDeleteShortcutRef.current?.(), []);

  const activate = (event: React.MouseEvent | React.PointerEvent | React.KeyboardEvent) => {
    const modified = event.shiftKey || event.metaKey || event.ctrlKey;
    if (!model.selectable && modified) return;
    onActivate(
      { shiftKey: event.shiftKey, metaKey: event.metaKey || event.ctrlKey },
      modified ? null : model.opening,
    );
    disarmDeleteShortcut();
    if (!modified) onOpened?.();
    // The environment's terminal or composer takes focus next, so the chord
    // is caught briefly at the window until the user does anything else.
    // Normal activation clears multi-select; use the resulting single-row eligibility.
    if (!model.menu.deleteDisabled && !modified && !onOpened) {
      disarmDeleteShortcutRef.current = armRowDeleteShortcut(() => setDeleteOpen(true));
    }
  };

  // A plain press opens the row as the button goes down (ui-performance plan
  // item 2004). The row's drag starts only from its grip, a sibling element,
  // so a press here never begins a drag. A surface that closes when a row
  // opens (`onOpened`) keeps opening on click, so its rows are not torn down
  // under a button still held.
  const press = useSelectOnPress<HTMLDivElement>(activate, {
    enabled: !onOpened && !multiSelectActive,
  });

  const showRetry = Boolean(model.deleteFailureText) && !model.menu.deleteDisabled;
  const countsAfterRetry = repositoryMember && showRetry;
  const changeBadge = changes && (
    // Last known while the machine is away. Preserve row activation when
    // Retry puts the badge outside the main button.
    <span
      id={changesDescriptionId}
      className={cn("contents", !facts.live && "[&>*]:opacity-60")}
      onClick={countsAfterRetry ? activate : undefined}
      onMouseEnter={countsAfterRetry ? tooltip.show : undefined}
      onMouseLeave={countsAfterRetry ? tooltip.hide : undefined}
    >
      <RowChangeBadge changes={changes} />
    </span>
  );

  return (
    <>
      <ContextMenu>
        <ContextMenuTrigger className="contents">
          {/* Row container. Deliberately NOT the button: the checkbox and the
              actions trigger are siblings of the selectable region, because
              ARIA treats the children of `role="button"` as presentational and
              would hide any control nested inside it from assistive tech. */}
          <div
            ref={tooltipAnchorRef}
            // Shift-click extends the multi-select; without this the browser
            // also extends a text selection across the rows it passes.
            onMouseDown={(event) => {
              if (event.shiftKey) event.preventDefault();
            }}
            className={cn(
              "group flex w-full items-center gap-2 py-1 pr-2 text-[13px] transition-colors",
              // Stops a long-press from starting a text selection on touch.
              isMobile && "select-none",
              multiSelect?.checked && multiSelectActive && "bg-zinc-800/50",
              model.dimmed && "opacity-60",
            )}
          >
            {/* A delete in flight shows its spinner instead of a checkbox: there
                is nothing useful left to select. A failed cleanup keeps both,
                so a bulk delete can retry it. */}
            {multiSelectActive && model.selectable && (
              <Checkbox
                checked={multiSelect.checked}
                onCheckedChange={multiSelect.onToggle}
                className="h-4 w-4 shrink-0"
              />
            )}
            <div
              role="button"
              aria-busy={pending || undefined}
              tabIndex={0}
              // A range runs over the rows as drawn; a delete in flight has nothing to select.
              data-environment-selection-id={model.selectable ? multiSelect?.id : undefined}
              onPointerEnter={(event) => {
                if (!onIntent || event.pointerType === "touch") return;
                clearTimeout(intentTimer.current);
                intentTimer.current = setTimeout(onIntent, 120);
              }}
              onPointerLeave={() => {
                clearTimeout(intentTimer.current);
                press.reset();
              }}
              onPointerCancel={() => {
                clearTimeout(intentTimer.current);
                press.reset();
              }}
              onPointerDown={(event) => {
                clearTimeout(intentTimer.current);
                onIntent?.();
                press.onPointerDown(event);
              }}
              onMouseDown={press.onMouseDown}
              onClick={(event) => {
                if (!press.consumeClick(event)) activate(event);
              }}
              onKeyDown={(event) => {
                press.reset();
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  activate(event);
                  return;
                }
                if (isDeleteRowChord(event)) {
                  event.preventDefault();
                  // Opens the same confirmation as the menu's Delete; holding
                  // the keys must not reopen it behind the dialog.
                  if (canRequestDelete && !event.repeat) setDeleteOpen(true);
                }
              }}
              aria-keyshortcuts={canRequestDelete ? DELETE_ROW_KEYSHORTCUTS : undefined}
              onMouseEnter={tooltip.show}
              onMouseLeave={tooltip.hide}
              onFocus={(event) => {
                // Only keyboard focus opens it. Focus also comes back here after
                // a mouse action elsewhere, such as dismissing a toast, and the
                // tooltip would then cover the row below with no pointer near it.
                if (event.target.matches(":focus-visible")) tooltip.show();
              }}
              onBlur={tooltip.hide}
              aria-label={model.accessibleLabel}
              aria-describedby={
                [
                  model.nameSignal && signalDescriptionId,
                  stateDescription && stateDescriptionId,
                  changes && changesDescriptionId,
                ]
                  .filter(Boolean)
                  .join(" ") || undefined
              }
              aria-current={selected && !multiSelectActive ? "true" : undefined}
              className={cn(
                "flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left transition-colors",
                selected && !multiSelectActive
                  ? "text-foreground"
                  : "text-muted-foreground group-hover:text-foreground",
              )}
            >
              {model.spinner === "deleting" ? (
                <Loader2 className="h-4 w-4 shrink-0 animate-spin text-destructive" />
              ) : model.spinner === "transition" ? (
                <Loader2 className="h-4 w-4 shrink-0 animate-spin text-amber-500" />
              ) : multiSelectActive ? null : (
                <EnvironmentStatusMarker
                  local={model.isLocal}
                  state={model.markerState}
                  machine={model.markerMachine}
                />
              )}
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex min-w-0 items-center gap-1.5">
                  <EnvironmentNameShimmer
                    signal={model.nameSignal}
                    id={nameId}
                    className="truncate font-medium leading-4"
                  >
                    {model.rowName}
                  </EnvironmentNameShimmer>
                  <EnvironmentNameIcons
                    buildPipeline={facts.buildPipeline}
                    prState={facts.prState}
                    autoMerge={facts.autoMerge}
                  />
                  <EnvironmentNameSignalMarker
                    signal={model.nameSignal}
                    descriptionId={signalDescriptionId}
                  />
                  {model.markerMachine &&
                    (facts.deleting || multiSelectActive || model.spinner === "transition") && (
                      <MachineDot
                        machineName={model.markerMachine.name}
                        colorToken={model.markerMachine.colorToken}
                        status={model.markerMachine.status}
                        shape={model.isLocal ? "circle" : "square"}
                      />
                    )}
                  {model.bellLabel && (
                    <UnreadBellIcon className="h-3 w-3" aria-label={model.bellLabel} />
                  )}
                </span>
                {subtitle && (
                  <span className="truncate text-[11px] font-normal leading-4 text-zinc-500">
                    {subtitle}
                  </span>
                )}
                {model.deleteFailureText && (
                  <span
                    className="truncate text-[11px] font-normal leading-4 text-failure"
                    title={model.deleteFailureText}
                  >
                    {model.deleteFailureText}
                  </span>
                )}
                {facts.deleting && facts.deletingSince && (
                  <SlowDeleteNotice since={facts.deletingSince} step={facts.deletingStep} />
                )}
                {createNotice && (
                  <span
                    data-testid="environment-create-notice"
                    className="truncate text-[11px] font-normal leading-4 text-amber-600 dark:text-amber-400"
                    title={createNotice.description}
                  >
                    {createNotice.title}
                  </span>
                )}
              </span>
              {!countsAfterRetry && changeBadge}
            </div>
            {showRetry && (
              <button
                type="button"
                onClick={() => setDeleteOpen(true)}
                className="shrink-0 rounded px-1.5 text-[11px] leading-5 text-failure transition-colors hover:bg-zinc-700/60 focus-hairline"
                aria-describedby={nameId}
              >
                Retry
              </button>
            )}
            {createNotice && (
              <button
                type="button"
                onClick={() => dismissEnvironmentCreateNotice(facts.environmentId)}
                className="shrink-0 rounded px-1.5 text-[11px] leading-5 text-muted-foreground transition-colors hover:bg-zinc-700/60 hover:text-foreground focus-hairline"
                aria-label={`Dismiss: ${createNotice.title}`}
              >
                Dismiss
              </button>
            )}
            {countsAfterRetry && changeBadge}
            {stateDescription && (
              <span id={stateDescriptionId} className="sr-only">
                {stateDescription}
              </span>
            )}
            {isMobile && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    className="-my-1 -mr-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-zinc-700/60 hover:text-foreground focus-hairline"
                    // The label stays generic and the row name is attached as a
                    // description: folding the name into the label would make
                    // every "<name>" role+name query in the app ambiguous.
                    aria-label="Environment actions"
                    aria-describedby={nameId}
                    // Radix's ContextMenu opens on a touch long-press anywhere
                    // inside its trigger, which includes this button. Without
                    // this the long-press timer races the dropdown open.
                    onPointerDown={(event) => event.stopPropagation()}
                  >
                    <MoreVertical className="h-4 w-4" aria-hidden="true" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <EnvironmentMenuItems
                    items={menuItems}
                    Item={DropdownMenuItem}
                    Separator={DropdownMenuSeparator}
                  />
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
          {/* A sibling of the row, not inside its button: a control nested in
              `role="button"` would be hidden from assistive tech. */}
          {model.attention && !multiSelectActive && (
            <EnvironmentAttentionLine
              environmentId={model.environmentId}
              attention={model.attention}
              source={facts.live ? attentionSource : null}
              onOpen={(tabId, interactionId) => {
                if (!tabId && model.opening?.type === "failure")
                  onActivate({ shiftKey: false, metaKey: false }, model.opening);
                else onOpenAttention(tabId, interactionId);
                onOpened?.();
              }}
              describedBy={nameId}
            />
          )}
        </ContextMenuTrigger>
        <HoverTooltipContent
          anchorRef={tooltipAnchorRef}
          open={tooltip.open}
          side="bottom"
          align="start"
          sideOffset={4}
          onMouseEnter={tooltip.show}
          onMouseLeave={tooltip.hide}
        >
          <EnvironmentTooltipBody
            name={model.displayName}
            machine={model.cardMachine}
            details={tooltipDetails}
            nameSignal={model.nameSignal}
            agentSummary={agentSummary}
            changes={changes ? <RowChangeSummary changes={changes} /> : null}
            onCopyAddress={actions.copyAddress}
          />
        </HoverTooltipContent>
        <ContextMenuContent>
          <EnvironmentMenuItems
            items={menuItems}
            Item={ContextMenuItem}
            Separator={ContextMenuSeparator}
          />
        </ContextMenuContent>
      </ContextMenu>
      {restartOpen && (
        <LazyLoadBoundary
          loadingFallback={
            <LazyDialogLoadingFallback
              isLoading={LazyRestartBackendDialog.isLoading}
              onCancel={() => setRestartOpen(false)}
            />
          }
        >
          <LazyRestartBackendDialog
            name={model.displayName}
            machine={facts.machine?.name}
            target={model.isLocal ? "local" : "container"}
            disabled={model.menu.restartDisabled}
            onCancel={() => setRestartOpen(false)}
            onConfirm={() => {
              setRestartOpen(false);
              actions.restart();
            }}
          />
        </LazyLoadBoundary>
      )}
      <EnvironmentDeleteDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        onConfirm={() => {
          setDeleteOpen(false);
          actions.confirmDelete();
        }}
        name={model.displayName}
        machineName={facts.machine?.name ?? null}
        projectHome={model.isProjectHome}
        local={model.isLocal}
        running={model.isRunning}
        hasPullRequest={Boolean(tooltipDetails.prUrl)}
        notice={deleteNotice?.(deleteOpen)}
      />
    </>
  );
}
