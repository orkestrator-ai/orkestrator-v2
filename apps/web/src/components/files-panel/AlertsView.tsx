import { CircleAlert, CircleCheck, MessageCircleQuestion, UserRoundX } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { useMinuteClock } from "@/hooks/useMinuteClock";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { openCoordinatorWorkTarget } from "@/lib/coordinator-work-navigation";
import { openMachineWorkspace } from "@/lib/federation/open-workspace";
import { MOBILE_SHELL_MEDIA_QUERY } from "@/lib/mobile-shell";
import { portalStore } from "@/lib/portal/portal-store";
import { requestGlobalSettings } from "@/lib/settings-navigation";
import { cn } from "@/lib/utils";
import { useAlertsStore, type WindowAlert } from "@/stores/alertsStore";
import { useFilesPanelChromeStore } from "@/stores/filesPanelChromeStore";
import { toast } from "sonner";

function openAlert(row: WindowAlert) {
  const { nodeId, target } = row;
  // A cached leaf row must never be mistaken for a local id during reconnect.
  if (
    nodeId &&
    (!portalStore.getState().selfId ||
      !portalStore.getState().nodes.some((node) => node.nodeId === nodeId && node.available))
  ) {
    toast.error(`${row.machine} is unavailable`);
    return;
  }
  if (target.kind === "account") {
    requestGlobalSettings(target.platform, nodeId);
    return;
  }
  const { projectId, environmentId, tabId, interactionId } = target;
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
        useAlertsStore.getState().markRead(row.id);
        if (mobile) useFilesPanelChromeStore.getState().closePanel();
        openAlert(row);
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

export function AlertsView() {
  const rows = useAlertsStore((state) => state.rows);
  const ready = useAlertsStore((state) => state.ready);
  const mobile = useMediaQuery(MOBILE_SHELL_MEDIA_QUERY);
  const visible = rows.filter((row) => !row.removed);
  if (!visible.length && !ready)
    return (
      <div role="status" aria-label="Loading alerts" className="space-y-4 p-4">
        <Skeleton className="h-4 w-20" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
      </div>
    );
  if (!visible.length)
    return (
      <div className="flex flex-col items-center gap-2 py-10 text-sm text-muted-foreground">
        <CircleCheck className="size-7 opacity-50" aria-hidden />
        No alerts
      </div>
    );
  return (
    <div role="region" aria-label="Alerts" className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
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
