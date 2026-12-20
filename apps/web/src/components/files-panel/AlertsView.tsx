import { CircleAlert, CircleCheck, MessageCircleQuestion, UserRoundX } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useMinuteClock } from "@/hooks/useMinuteClock";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { openCoordinatorWorkTarget } from "@/lib/coordinator-work-navigation";
import { openMachineWorkspace } from "@/lib/federation/open-workspace";
import { MOBILE_SHELL_MEDIA_QUERY } from "@/lib/mobile-shell";
import { portalStore } from "@/lib/portal/portal-store";
import { requestGlobalSettings } from "@/lib/settings-navigation";
import { cn } from "@/lib/utils";
import { useEnvironmentActions } from "@/hooks/useEnvironments";
import { useAlertsStore, type WindowAlert } from "@/stores/alertsStore";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { useProjectStore } from "@/stores/projectStore";
import { uiStore } from "@/stores/uiStore";
import { appCommandScope } from "@/lib/node-scope-slots";
import { useFilesPanelChromeStore } from "@/stores/filesPanelChromeStore";
import { toast } from "sonner";

/** How long a click on a wait waits for the owner to name its tab. */
export const PENDING_TAB_MS = 15_000;

let pendingTab: (() => void) | null = null;

/** Drop a click still waiting for its tab (another click, or tests' `afterEach`). */
export function cancelPendingAlertNavigation(): void {
  pendingTab?.();
}

function tabKnown(row: WindowAlert) {
  return row.target.kind !== "question" || (!!row.target.tabId && !row.target.provisional);
}

/**
 * A wait clicked before the owner's registry named its tab opens the
 * environment at once, then its tab as soon as the alert learns it. Leaving
 * the environment, another click, the alert resolving or a timeout cancel it.
 */
function awaitTab(row: WindowAlert) {
  cancelPendingAlertNavigation();
  const environmentId = row.target.kind === "account" ? null : row.target.environmentId;
  const stop = () => {
    clearTimeout(timer);
    unsubscribe();
    unwatchSelection();
    if (pendingTab === stop) pendingTab = null;
  };
  const timer = setTimeout(stop, PENDING_TAB_MS);
  const unsubscribe = useAlertsStore.subscribe((state) => {
    const current = state.rows.find((candidate) => candidate.id === row.id);
    if (!current?.active || current.removed) return stop();
    if (!tabKnown(current)) return;
    stop();
    openAlert(current);
  });
  // Selection is this window's own; another machine's workspace has none here.
  const ui = row.nodeId ? null : appCommandScope().store(uiStore);
  let selected = ui ? ui.getState().selectedEnvironmentId : null;
  const unwatchSelection = !ui
    ? () => undefined
    : ui.subscribe((state) => {
        if (state.selectedEnvironmentId === selected) return;
        selected = state.selectedEnvironmentId;
        if (selected !== environmentId) stop();
      });
  pendingTab = stop;
}

/** Opens what the alert is about; false when its machine cannot be reached. */
function openAlert(row: WindowAlert): boolean {
  const { nodeId, target } = row;
  // A cached leaf row must never be mistaken for a local id during reconnect.
  if (
    nodeId &&
    (!portalStore.getState().selfId ||
      !portalStore.getState().nodes.some((node) => node.nodeId === nodeId && node.available))
  ) {
    toast.error(`${row.machine} is unavailable`);
    return false;
  }
  if (target.kind === "account") {
    requestGlobalSettings(target.platform, nodeId);
    return true;
  }
  const { projectId, environmentId, interactionId } = target;
  // A guessed tab is not opened: the owner's answer may name another one.
  const tabId = tabKnown(row) ? target.tabId : undefined;
  const workTarget = {
    type: "worker-tab" as const,
    projectId,
    environmentId,
    tabId,
    interactionId,
  };
  openMachineWorkspace({
    connectionId: nodeId ?? "",
    projectId,
    environmentId,
    title: row.title,
    boardTab: target.home ? "home" : undefined,
    workTarget,
  });
  if (!nodeId && tabId) openCoordinatorWorkTarget(workTarget);
  return true;
}

function activate(row: WindowAlert) {
  cancelPendingAlertNavigation();
  if (!openAlert(row)) return;
  // Read only once the user has reached what the alert is about.
  useAlertsStore.getState().markRead(row.id);
  if (row.active && !tabKnown(row)) awaitTab(row);
}

const icons = { question: MessageCircleQuestion, error: CircleAlert, account: UserRoundX };

function AlertRow({ row, mobile }: { row: WindowAlert; mobile: boolean }) {
  const now = useMinuteClock();
  const Icon = icons[row.target.kind];
  const remove = () => useAlertsStore.getState().remove(row.id);
  const context = [row.machine, row.subtitle].filter(Boolean).join(" · ");
  const timestamp = new Date(row.at);
  return (
    <button
      type="button"
      className="focus-hairline flex w-full items-start gap-2.5 rounded-lg px-2 py-2.5 text-left hover:bg-white/5"
      title={`${context} — ${row.title}\n${timestamp.toLocaleString()}\nRight-click to remove`}
      onClick={() => {
        if (mobile) useFilesPanelChromeStore.getState().closePanel();
        activate(row);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        remove();
      }}
      onKeyDown={(event) => {
        if (event.key === "Delete") {
          event.preventDefault();
          remove();
        }
      }}
    >
      <Icon
        aria-hidden
        className={cn("mt-0.5 size-4 shrink-0", row.read ? "text-zinc-500" : "text-amber-400")}
      />
      <span className="min-w-0 flex-1">
        <span
          className={cn(
            "block truncate text-[13px] font-medium",
            row.read ? "text-zinc-400" : "text-amber-400",
          )}
        >
          {row.title}
        </span>
        <span className="mt-0.5 block truncate text-xs text-muted-foreground">{context}</span>
      </span>
      <time
        dateTime={timestamp.toISOString()}
        className="mt-0.5 shrink-0 text-[10px] tabular-nums text-muted-foreground"
      >
        {timestamp.toDateString() === now.toDateString()
          ? timestamp.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
          : timestamp.toLocaleDateString(undefined, { day: "numeric", month: "short" })}
      </time>
    </button>
  );
}

/** Projects whose first environment read failed: their alerts are not known. */
function PartialReadNotice() {
  const projects = useProjectStore((state) => state.projects);
  const failedIds = useEnvironmentStore((state) => state.failedInitialProjectIds);
  const failed = projects.filter((project) => failedIds.has(project.id));
  const { loadEnvironments } = useEnvironmentActions({ listenForRenameEvents: false });
  if (!failed.length) return null;
  return (
    <div
      role="alert"
      className="mx-2 mt-3 space-y-2 rounded-lg border border-border/70 px-3 py-2.5"
    >
      <p className="text-xs text-muted-foreground">
        Could not read environments for{" "}
        {failed.length === 1 ? failed[0]!.name : `${failed.length} projects`}. Their alerts are not
        shown.
      </p>
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          for (const project of failed)
            void loadEnvironments(project.id, { silent: true, reconcileStatus: false });
        }}
      >
        Retry
      </Button>
    </div>
  );
}

export function AlertsView() {
  const rows = useAlertsStore((state) => state.rows);
  const ready = useAlertsStore((state) => state.ready);
  const partial = useEnvironmentStore((state) => state.failedInitialProjectIds.size > 0);
  const mobile = useMediaQuery(MOBILE_SHELL_MEDIA_QUERY);
  const visible = rows.filter((row) => !row.removed);
  if (!visible.length && !ready && !partial)
    return (
      <div role="status" aria-label="Loading alerts" className="space-y-4 p-4">
        <Skeleton className="h-4 w-20" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
      </div>
    );
  if (!visible.length)
    return (
      <>
        <PartialReadNotice />
        <div className="flex flex-col items-center gap-2 py-10 text-sm text-muted-foreground">
          <CircleCheck className="size-7 opacity-50" aria-hidden />
          No alerts
        </div>
      </>
    );
  return (
    <div role="region" aria-label="Alerts" className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
      <PartialReadNotice />
      {[false, true].map((read) => {
        const label = read ? "Read" : "Unread";
        const items = visible.filter((row) => row.read === read);
        return (
          items.length > 0 && (
            <section
              key={label}
              aria-label={label}
              className="pt-3 [&+section]:mt-2 [&+section]:border-t [&+section]:border-border/70"
            >
              <h3 className="mb-1 px-2 text-xs font-semibold text-foreground">{label}</h3>
              {items.map((row) => (
                <AlertRow key={row.id} row={row} mobile={mobile} />
              ))}
            </section>
          )
        );
      })}
    </div>
  );
}
