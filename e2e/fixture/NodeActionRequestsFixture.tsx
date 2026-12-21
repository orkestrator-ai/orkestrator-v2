import { FederationProvider } from "../../apps/web/src/components/federation/FederationProvider";
import {
  NodeActionRequestsDialog,
  resetActionRequestEditorsForTests,
} from "../../apps/web/src/components/federation/NodeActionRequestsDialog";
import { Toaster } from "../../apps/web/src/components/ui/sonner";
import type { NodeActionRequestView } from "../../apps/web/src/lib/portal/portal-store";

const requests: NodeActionRequestView[] = ["worker-a", "worker-b"].map((name) => ({
  requestId: name,
  kind: "delete-environment",
  state: "pending",
  targets: [{ nodeId: "self", nodeName: "Build box", environmentId: name, environmentName: name }],
}));

const DELETION_DECISIONS = "node-action-fixture-decisions";
/** Without a scenario, show the queued single deletions above. */
const SCENARIO = "node-action-fixture-scenario";

const owner = { nodeId: "self", nodeName: "Build box" };
const scenarios: Record<string, unknown[]> = {
  batch: [
    {
      requestId: "batch",
      kind: "delete-environments",
      state: "pending",
      reason: "Delete the four review environments.",
      targets: ["Search redesign", "Checkout fixes", "API migration", "Release notes"].map(
        (name, index) => ({
          environmentId: name,
          environmentName: name,
          projectName: "Storefront",
          nodeId: String(index),
          nodeName: ["Desk", "Build box", "Studio", "Laptop"][index],
          deletion: {
            running: index === 0,
            uncommitted: index === 1 ? true : index === 3 ? null : false,
            openPr: index === 1 || index === 2,
            ...(index === 3 ? { unavailable: "Machine unavailable." } : {}),
          },
        }),
      ),
    },
  ],
  // A former command node, now a leaf, still holds a request for another machine.
  "route-blocked": [
    {
      requestId: "patch",
      kind: "apply-root-changes",
      state: "pending",
      reason: "The worker needs the schema change you have not committed yet.",
      approvalUnavailable:
        "This machine is now controlled by another command node and cannot reach Desk, so it cannot carry this out. Reject it, then ask the coordinator again.",
      targets: [
        {
          nodeId: "desk",
          nodeName: "Desk",
          environmentId: "worker",
          environmentName: "api-worker",
          projectId: "p",
          nodeProjectId: "p-desk",
          files: ["db/schema.sql"],
        },
      ],
    },
    // A kind a newer Orkestrator added: announced, never offered.
    { requestId: "newer", kind: "launch-rocket", state: "pending", targets: [owner] },
  ],
  "editor-failed": [
    {
      requestId: "agents",
      kind: "update-agents-md",
      state: "pending",
      targets: [{ ...owner, projectId: "p", projectName: "web" }],
      agentsMd: { changes: [{ action: "add", text: "Run the focused tests first." }] },
    },
  ],
};

export function installNodeActionRequestsFixture() {
  const native = window.orkestrator!;
  const first = Promise.withResolvers<void>();
  const decisions: string[] = JSON.parse(sessionStorage.getItem(DELETION_DECISIONS) ?? "[]");
  const scenario = sessionStorage.getItem(SCENARIO);
  // The review's code fails to arrive, as a stale chunk after an update would.
  if (scenario === "editor-failed") {
    resetActionRequestEditorsForTests({
      "update-agents-md": () =>
        Promise.reject(new TypeError("Failed to fetch dynamically imported module")),
    });
  }
  window.orkestrator = {
    ...native,
    invoke: async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
      if (command === "list_node_action_requests") {
        const rows = scenario ? (scenarios[scenario] ?? []) : requests;
        return rows.filter(
          (row) => !decisions.includes((row as { requestId: string }).requestId),
        ) as T;
      }
      if (command === "resolve_node_action_request") {
        const requestId = String(args?.requestId);
        decisions.push(requestId);
        sessionStorage.setItem(DELETION_DECISIONS, JSON.stringify(decisions));
        if (requestId === "batch") {
          sessionStorage.setItem("batch-decision", String(args?.decision));
          return (
            args?.decision === "approve"
              ? { state: "failed", result: { message: "Deleted 3 of 4 environments." } }
              : { state: "rejected" }
          ) as T;
        }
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
