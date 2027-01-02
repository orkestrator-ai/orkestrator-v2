import {
  CONTAINER_HOST_REACHABILITY_CHANGED_EVENT,
  initialContainerHostReachability,
} from "@orkestrator/protocol/container-host-reachability";
import { lazy, Suspense, useSyncExternalStore } from "react";
import { ContainerHostReachabilityNotice } from "../../apps/web/src/components/docker/ContainerHostReachabilityNotice";
import { LazyLoadBoundary } from "../../apps/web/src/components/LazyLoadBoundary";
import { FederationProvider } from "../../apps/web/src/components/federation/FederationProvider";
import {
  NODE_ACTION_REQUESTS_CHANGED_EVENT,
  NodeActionRequestsDialog,
  resetActionRequestEditorsForTests,
} from "../../apps/web/src/components/federation/NodeActionRequestsDialog";
import { ShellQueue } from "../../apps/web/src/components/federation/RemoteShellApprovalDialog";
import { SshPromptDialog } from "../../apps/web/src/components/federation/SshPromptDialog";
import { Toaster } from "../../apps/web/src/components/ui/sonner";
import type { NodeActionRequestView } from "../../apps/web/src/lib/portal/portal-store";

const DELETION_DECISIONS = "node-action-fixture-decisions";
/** Without a scenario, show the queued single deletions. */
const SCENARIO = "node-action-fixture-scenario";
/** Sent by a spec: one more deletion request arrives while the popup is open. */
const LATE_REQUEST = "node-action-fixture-late-request";
/** Sent by a spec: what the owner of the "slow" scenario now says of `storefront`. */
const SLOW_STATE = "node-action-fixture-slow-state";
/** `?shell=start`: a remote shell waits from the start; `?shell=later`: once the event below is sent. */
const SHELL = new URLSearchParams(window.location.search).get("shell");
const SHELL_REQUEST = "node-action-fixture-shell-request";
/** `?observers=failed`: the file every window observer loads from does not arrive. */
const OBSERVERS = new URLSearchParams(window.location.search).get("observers");
const OBSERVERS_FAILED = OBSERVERS === "failed";
/** `?observers=crashing`: one observer throws while this event's detail is true, and can be retried. */
const OBSERVER_CRASH = "node-action-fixture-observer-crash";
/** `?ssh=later`: OpenSSH asks for a passphrase once this event is sent. */
const SSH = new URLSearchParams(window.location.search).get("ssh") === "later";
const SSH_PROMPT = "node-action-fixture-ssh-prompt";
/** `?reachability=later`: containers turn out to be cut off once this event is sent. */
const REACHABILITY = new URLSearchParams(window.location.search).get("reachability") === "later";
const REACHABILITY_BLOCKED = "node-action-fixture-reachability-blocked";

type Target = NodeActionRequestView["targets"][number];
const owner = { nodeId: "self", nodeName: "Build box" };
const worker = (name: string, extra: Partial<Target> = {}): Target => ({
  ...owner,
  environmentId: name,
  environmentName: name,
  projectName: "Storefront",
  deletion: { running: false, uncommitted: false, openPr: false },
  ...extra,
});
const deletion = (
  requestId: string,
  targets: Target[],
  extra: Partial<NodeActionRequestView> = {},
): NodeActionRequestView => ({
  requestId,
  kind: targets.length > 1 ? "delete-environments" : "delete-environment",
  state: "pending",
  targets,
  ...extra,
});

const requests = ["worker-a", "worker-b"].map((name) => deletion(name, [worker(name)]));
const batch = deletion(
  "batch",
  ["Search redesign", "Checkout fixes", "API migration", "Release notes"].map((name, index) =>
    worker(name, {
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
  { reason: "Delete the four review environments." },
);

const shellRequest = () => ({
  id: "shell",
  state: "pending",
  source: "Build box",
  sourceId: owner.nodeId,
  target: "Desk",
  targetId: "desk",
  agent: "Codex · tab 9",
  scope: "node",
  purpose: "Read the service log",
  startedAt: Date.now(),
  expiresAt: Date.now() + 90_000,
});

const scenarios: Record<string, unknown[]> = {
  // Nothing waits until a spec sends a late request.
  none: [],
  one: [
    deletion("worker-a", [worker("worker-a")], { reason: "It is merged, so remove worker-a." }),
  ],
  // Requests of different ages and kinds, and one this machine cannot carry out.
  mixed: [
    batch,
    deletion("old-node", [
      { ...owner, environmentId: "legacy-import", environmentName: "legacy-import" },
    ]),
    deletion(
      "route",
      [worker("edge-cache", { nodeId: "laptop", nodeName: "Laptop", projectName: "Gateway" })],
      {
        reason: "The spike is finished.",
        approvalUnavailable:
          "Laptop is not a machine this command node controls, so it cannot carry this out. Reject it, then ask the coordinator again.",
      },
    ),
  ],
  // One blocked request names an environment that another request can delete.
  "blocked-duplicate": [
    deletion("free", [worker("worker-a")]),
    deletion("stuck", [worker("worker-a")], {
      reason: "It is merged.",
      approvalUnavailable: "This machine cannot reach Build box. Reject it, then ask again.",
    }),
  ],
  // One machine is still deleting when the command node gives up waiting.
  slow: [
    {
      ...deletion("slow", [
        worker("storefront", { nodeId: "0", nodeName: "Build box" }),
        worker("checkout", { nodeId: "1", nodeName: "Desk" }),
        worker("search", { nodeId: "1", nodeName: "Desk" }),
      ]),
      kind: "delete-environments",
    },
  ],
  many: Array.from({ length: 30 }, (_, index) =>
    deletion(`many-${index + 1}`, [
      worker(`review-environment-${index + 1}`, {
        deletion: { running: index % 4 === 0, uncommitted: index % 5 === 0, openPr: false },
      }),
    ]),
  ),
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
  // The coordinator was asked to restart at once although work runs.
  restart: [
    {
      requestId: "restart",
      kind: "restart-machines",
      state: "pending",
      targets: [
        { nodeId: "desk", nodeName: "Desk" },
        { nodeId: "laptop", nodeName: "Laptop" },
        owner,
      ],
      machineRestarts: {
        machines: [
          {
            nodeId: "desk",
            impact: {
              workingAgents: 2,
              waitingAgents: 1,
              activePipelines: 1,
              terminals: 3,
              hostServers: 2,
              measuredAt: "2027-01-01T09:00:00.000Z",
            },
          },
          { nodeId: "laptop", impact: null },
          {
            nodeId: owner.nodeId,
            impact: {
              workingAgents: 0,
              waitingAgents: 0,
              activePipelines: 0,
              terminals: 0,
              hostServers: 1,
              measuredAt: "2027-01-01T09:00:00.000Z",
            },
          },
        ],
      },
    },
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

const failed = (target: Target) =>
  target.deletion?.unavailable ??
  (target.environmentName === "Checkout fixes" ? "Merge in progress." : undefined);

export function installNodeActionRequestsFixture() {
  const native = window.orkestrator!;
  const decisions: string[] = JSON.parse(sessionStorage.getItem(DELETION_DECISIONS) ?? "[]");
  const scenario = sessionStorage.getItem(SCENARIO);
  const rows = [...(scenario ? (scenarios[scenario] ?? []) : requests)] as NodeActionRequestView[];
  const listeners = new Set<(payload: never) => void>();
  /** Listeners of the other events a spec can have the backend send. */
  const others = new Map<string, Set<(payload: never) => void>>([
    ["ssh-auth-prompt", new Set()],
    [CONTAINER_HOST_REACHABILITY_CHANGED_EVENT, new Set()],
  ]);
  const emit = (event: string, payload: unknown) => {
    for (const listener of others.get(event) ?? []) listener(payload as never);
  };
  window.addEventListener(OBSERVER_CRASH, (event) => {
    observerCrashed = (event as CustomEvent<boolean>).detail;
  });
  const sshPrompt = {
    promptId: "ssh",
    kind: "passphrase",
    message: "Enter passphrase for key id_ed25519",
  };
  let sshAsked = false;
  window.addEventListener(SSH_PROMPT, () => {
    sshAsked = true;
    emit("ssh-auth-prompt", sshPrompt);
  });
  window.addEventListener(REACHABILITY_BLOCKED, () =>
    emit(CONTAINER_HOST_REACHABILITY_CHANGED_EVENT, {
      ...initialContainerHostReachability(),
      status: "blocked",
      reason: null,
      summary: "Agents in Docker containers can't reach Orkestrator: the connection timed out.",
    }),
  );
  let shells = SHELL === "start" ? [shellRequest()] : [];
  window.addEventListener(SHELL_REQUEST, () => (shells = [shellRequest()]));
  let slow: object = { waiting: { deleting: true, step: "worktree" } };
  const slowRequest = () => ({
    requestId: "slow",
    state: "waiting" in slow ? "approved" : "failed",
    result: {
      message: "",
      deletions: [
        { nodeId: "0", environmentId: "storefront", status: "outcome-unknown", ...slow },
        { nodeId: "1", environmentId: "checkout", status: "deleted" },
        {
          nodeId: "1",
          environmentId: "search",
          status: "failed",
          reason: "It started running after the review.",
        },
      ],
    },
  });
  window.addEventListener(SLOW_STATE, (event) => {
    slow = (event as CustomEvent<object>).detail;
    for (const listener of listeners) listener(undefined as never);
  });
  window.addEventListener(LATE_REQUEST, () => {
    rows.push(deletion("late", [worker("late-worker")]));
    for (const listener of listeners) listener(undefined as never);
  });
  // The review's code fails to arrive, as a stale chunk after an update would.
  if (scenario === "editor-failed") {
    resetActionRequestEditorsForTests({
      "update-agents-md": () =>
        Promise.reject(new TypeError("Failed to fetch dynamically imported module")),
    });
  }
  window.orkestrator = {
    ...native,
    ...(SSH && {
      connections: {
        answerSshPrompt: (promptId: string, answer: string | null) =>
          sessionStorage.setItem(`decision:${promptId}`, JSON.stringify(answer)),
      } as NonNullable<typeof native.connections>,
    }),
    listen: (event, listener) => {
      // The base fixture serves no events, so only these have a source.
      const own = event === NODE_ACTION_REQUESTS_CHANGED_EVENT ? listeners : others.get(event);
      if (!own) return () => {};
      own.add(listener);
      // A spec can ask before the page has mounted the dialog that listens.
      if (event === "ssh-auth-prompt" && sshAsked) listener(sshPrompt as never);
      return () => own.delete(listener);
    },
    invoke: async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
      if (command === "get_remote_access") {
        return {
          nodeId: owner.nodeId,
          mode: "ask",
          disabled: [],
          revision: 0,
          machines: [],
          changes: "allowed",
          unblock: false,
          auditFailed: false,
          sessions: shells,
        } as T;
      }
      if (command === "manage_remote_access") {
        sessionStorage.setItem(`decision:${String(args?.id)}`, String(args?.action));
        shells = [];
        return { ok: true } as T;
      }
      if (command === "list_node_action_requests") {
        if (args?.requestId === "slow") return [slowRequest()] as T;
        return rows.filter((row) => !decisions.includes(row.requestId)) as T;
      }
      if (command === "resolve_node_action_request") {
        const requestId = String(args?.requestId);
        decisions.push(requestId);
        sessionStorage.setItem(DELETION_DECISIONS, JSON.stringify(decisions));
        sessionStorage.setItem(`decision:${requestId}`, String(args?.decision));
        if (args?.decision !== "approve") return { state: "rejected" } as T;
        if (requestId === "slow") return slowRequest() as T;
        const row = rows.find((entry) => entry.requestId === requestId);
        if (row?.kind !== "delete-environments") {
          return { state: "executed", result: { message: `Deleted ${requestId}.` } } as T;
        }
        return {
          state: "failed",
          result: {
            message: "Some environments were not deleted.",
            deletions: row.targets.map((target) => ({
              nodeId: target.nodeId,
              environmentId: target.environmentId,
              status: failed(target) ? "failed" : "deleted",
              reason: failed(target),
            })),
          },
        } as T;
      }
      return native.invoke<T>(command, args);
    },
  };
}

const FailedObserver = lazy(() =>
  Promise.reject(new TypeError("Failed to fetch dynamically imported module")),
);

let observerCrashed = false;
const onObserverCrash = (changed: () => void) => {
  window.addEventListener(OBSERVER_CRASH, changed);
  return () => window.removeEventListener(OBSERVER_CRASH, changed);
};
function CrashingObserver() {
  if (useSyncExternalStore(onObserverCrash, () => observerCrashed)) {
    throw new Error("The observer crashed");
  }
  return null;
}

export function NodeActionRequestsFixture() {
  return (
    <FederationProvider>
      {/* In the App's order: its observers sit in four boundaries that fail together. */}
      {OBSERVERS_FAILED &&
        [0, 1, 2].map((index) => (
          <LazyLoadBoundary key={index}>
            <FailedObserver />
          </LazyLoadBoundary>
        ))}
      <Suspense fallback={null}>
        <NodeActionRequestsDialog />
      </Suspense>
      {SHELL && <ShellQueue owner={owner.nodeId} />}
      {SSH && <SshPromptDialog />}
      {REACHABILITY && <ContainerHostReachabilityNotice />}
      {OBSERVERS === "crashing" && (
        <LazyLoadBoundary>
          <CrashingObserver />
        </LazyLoadBoundary>
      )}
      {OBSERVERS_FAILED && (
        <LazyLoadBoundary>
          <FailedObserver />
        </LazyLoadBoundary>
      )}
      <Toaster />
    </FederationProvider>
  );
}
