import { useEffect } from "react";
import { toast } from "sonner";
import { backendForScope } from "@/lib/backend/scope-backend";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { onReconnectInScope } from "@/lib/node-scope-slots";
import { requestPaneTabActivation } from "@/lib/pane-layout-authoritative";

const labels = {
  fork: "Session fork",
  launch: "Terminal launch",
  address: "Address all",
  "terminal-address": "Address all",
  "tmux-address": "Address all",
  implement: "Plan implementation",
};

/** An observer owns only the notifications. The backend owns every action. */
export function useTabActionRecovery(scope: NodeScope, environmentId: string, active: boolean) {
  useEffect(() => {
    if (!active) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false,
      again = false;
    const shown = new Map<string, number>();
    const api = () => backendForScope(scope).tabActions();
    async function read() {
      if (disposed) return;
      if (reading) {
        again = true;
        return;
      }
      reading = true;
      clearTimeout(timer);
      let refresh = false;
      try {
        const { installationId, operations } = await api().list_tab_actions({ environmentId });
        if (disposed) return;
        const visible = new Set<string>();
        for (const row of operations) {
          if (row.state === "succeeded") continue;
          const id = installationId + ":" + row.operationId;
          const running = row.actions.includes("refresh");
          refresh ||= running;
          if (!running && !row.actions.includes("finish-fork") && visible.size >= 3) continue;
          visible.add(id);
          if ((shown.get(id) ?? -1) >= row.revision) continue;
          shown.set(id, row.revision);
          const label = labels[row.kind];
          if (running) {
            toast.loading(
              row.stage === "waiting-ready"
                ? "Waiting for environment setup"
                : label + " in progress",
              { id },
            );
          } else if (row.actions.includes("finish-fork")) {
            toast.error("The fork is ready to reconnect", {
              id,
              duration: Infinity,
              action: {
                label: "Finish fork",
                onClick: () => {
                  shown.delete(id);
                  void api()
                    .finish_session_fork({
                      environmentId,
                      tabId: row.tabId,
                      installationId,
                      operationId: row.operationId,
                    })
                    .then((result) => {
                      if (
                        !disposed &&
                        result.installationId === installationId &&
                        result.operation?.state === "succeeded"
                      )
                        requestPaneTabActivation(environmentId, result.operation.tabId, scope);
                    })
                    .catch(() =>
                      toast.error("Could not confirm the fork. Check the original session."),
                    )
                    .finally(read);
                },
              },
            });
          } else {
            toast.error(
              label +
                (row.actions.includes("inspect")
                  ? " could not be confirmed. Inspect the tab before retrying."
                  : " was not submitted. Review the tab before retrying."),
              { id },
            );
          }
        }
        for (const id of Array.from(shown.keys()))
          if (!visible.has(id)) {
            toast.dismiss(id);
            shown.delete(id);
          }
      } catch {
        // Older nodes cannot serve these actions. Never fall back to a local send.
        refresh = shown.size > 0;
      } finally {
        reading = false;
        if (!disposed && (again || refresh)) timer = setTimeout(read, again ? 0 : 1000);
        again = false;
      }
    }
    const stop = onReconnectInScope(scope, read).catch(() => () => {});
    window.addEventListener("focus", read);
    window.addEventListener("orkestrator-tab-action", read);
    void read();
    return () => {
      disposed = true;
      clearTimeout(timer);
      window.removeEventListener("focus", read);
      window.removeEventListener("orkestrator-tab-action", read);
      void stop.then((unlisten) => unlisten()).catch(() => undefined);
      for (const id of shown.keys()) toast.dismiss(id);
    };
  }, [scope, environmentId, active]);
}
