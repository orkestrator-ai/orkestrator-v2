import { useEffect, useState } from "react";
import { WifiOff } from "lucide-react";
import { useFederationScope, usePortalNode } from "@/components/federation/FederationProvider";
import { useSignal, useWindowScopeWithFallback } from "@/lib/node-scope/providers";
import { shownNodeScope } from "@/lib/node-scope/shown-scope";
import { useTransportConnectivity } from "@/lib/transport-connectivity";

/**
 * A blip shorter than this never shows the banner. The first reconnect is
 * 2 s away, so a backend restart or a brief network hiccup that recovers on
 * the first retry stays silent; a real outage shows within a few seconds.
 */
export const CONNECTION_BANNER_DELAY_MS = 4_000;

/**
 * Only the workspace on screen owns this notice. Hidden nodes can reconnect
 * independently. Mount it outside the shell's content host: that host is
 * hidden while another node's workspace is shown, and so would this be.
 */
export function ConnectionStatusBanner({
  delayMs = CONNECTION_BANNER_DELAY_MS,
  commandNoticeReplaced = false,
}: {
  delayMs?: number;
  /**
   * The window shows its own alert for this machine's backend (the Local
   * backend stopped). The banner then stays silent for this machine only;
   * another node shown on screen still gets its notice.
   */
  commandNoticeReplaced?: boolean;
}) {
  const windowScope = useWindowScopeWithFallback();
  useSignal(windowScope.selection);
  useSignal(windowScope.nodeScopes);
  const scope = shownNodeScope(windowScope);
  const { disconnected, since } = useTransportConnectivity(scope);
  const { bound, enabled } = useFederationScope();
  const leaf = usePortalNode(scope?.role === "leaf" ? scope.nodeId : null);
  const name = scope?.role === "leaf" ? leaf?.view.displayName : enabled ? bound?.name : null;
  // The outage (identified by its start) whose delay has elapsed.
  const [shownOutage, setShownOutage] = useState<number | null>(null);

  // This machine's own alert is up: no timer for a notice that would not show.
  const replaced = commandNoticeReplaced && scope?.role !== "leaf";

  useEffect(() => {
    if (replaced || !disconnected || since === null) return;
    const timer = setTimeout(
      () => setShownOutage(since),
      Math.max(0, since + delayMs - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [replaced, disconnected, since, delayMs]);

  if (replaced || !disconnected || since === null || shownOutage !== since) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="connection-status-banner"
      className="pointer-events-none fixed inset-x-0 top-2 z-[85] flex justify-center px-4"
    >
      <div className="flex items-center gap-2 rounded-md border border-border bg-popover/95 px-3 py-1.5 text-xs text-popover-foreground shadow-lg backdrop-blur-sm">
        <WifiOff className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="wrap-anywhere">
          Reconnecting live updates{name ? ` for ${name}` : ""}. Some views may show the last data
          received.
        </span>
      </div>
    </div>
  );
}
