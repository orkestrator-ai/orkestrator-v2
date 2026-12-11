import { FederationProvider } from "../../apps/web/src/components/federation/FederationProvider";
import { NodeActionRequestsDialog } from "../../apps/web/src/components/federation/NodeActionRequestsDialog";
import { Toaster } from "../../apps/web/src/components/ui/sonner";
import type { NodeActionRequestView } from "../../apps/web/src/lib/portal/portal-store";

const requests: NodeActionRequestView[] = ["worker-a", "worker-b"].map((name) => ({
  requestId: name,
  kind: "delete-environment",
  state: "pending",
  targets: [{ nodeId: "self", nodeName: "Build box", environmentId: name, environmentName: name }],
}));

const DELETION_DECISIONS = "node-action-fixture-decisions";

export function installNodeActionRequestsFixture() {
  const native = window.orkestrator!;
  const first = Promise.withResolvers<void>();
  const decisions: string[] = JSON.parse(sessionStorage.getItem(DELETION_DECISIONS) ?? "[]");
  window.orkestrator = {
    ...native,
    invoke: async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
      if (command === "list_node_action_requests") {
        return requests.filter(({ requestId }) => !decisions.includes(requestId)) as T;
      }
      if (command === "resolve_node_action_request") {
        const requestId = String(args?.requestId);
        decisions.push(requestId);
        sessionStorage.setItem(DELETION_DECISIONS, JSON.stringify(decisions));
        if (requestId === "worker-a") await first.promise;
        else first.resolve();
        return { state: "executed", result: { message: `Deleted ${requestId}.` } } as T;
      }
      return native.invoke<T>(command, args);
    },
  };
}

export function NodeActionRequestsFixture() {
  return (
    <FederationProvider>
      <NodeActionRequestsDialog />
      <Toaster />
    </FederationProvider>
  );
}
