import { useCallback, useEffect, useState } from "react";
import type {
  GitWorkflowIntent,
  GitWorkflowSnapshot,
} from "@orkestrator/protocol/contract/domains/projects";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { backendForScope } from "@/lib/backend/scope-backend";
import { GitWorkflowsUnsupportedError } from "@/lib/backend/projects-environments";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { createUuid } from "@/lib/uuid";
import { claimTabLaunch, type TabLaunchHandle } from "@/lib/tab-launch";

interface Choices {
  initialAgentModel?: string;
  initialReasoningEffort?: string;
  initialFastMode?: boolean;
}

export function useGitWorkflow(
  scope: NodeScope,
  environmentId: string | null | undefined,
  begin: (environmentId: string, id: string, title: string) => TabLaunchHandle,
) {
  const api = backendForScope(scope);
  const [pending, setPending] = useState<{ scope: NodeScope; environmentId: string } | null>(null);
  // A node that predates backend-started workflows cannot start any of them.
  const [unsupported, setUnsupported] = useState<NodeScope | null>(null);
  const [revision, refresh] = useState(0);
  // This is a projection only. No local timer can release the reservation.
  useEffect(() => {
    if (!environmentId) return;
    const target = { environmentId, workflow: "pr.create" as const };
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      let active = false;
      try {
        const { operation, busy } = await api.getGitWorkflow(target);
        if (stopped || scope.disposed) return;
        setUnsupported(null);
        // Another client's or credential's Create PR holds the environment too.
        active = busy || (operation?.actions.includes("refresh") ?? false);
        setPending(active ? { scope, environmentId: target.environmentId } : null);
      } catch (error) {
        if (error instanceof GitWorkflowsUnsupportedError) {
          if (!stopped && !scope.disposed) setUnsupported(scope);
          return;
        }
        /* An unavailable snapshot says nothing about acceptance. */
      }
      if (!stopped && !scope.disposed) timer = setTimeout(read, active ? 1500 : 15000);
    }
    const reconnect = () => refresh((v) => v + 1);
    window.addEventListener("online", reconnect);
    window.addEventListener("focus", reconnect);
    void read();
    return () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener("online", reconnect);
      window.removeEventListener("focus", reconnect);
    };
  }, [api, environmentId, scope, revision]);

  const launchGitWorkflow = useCallback(
    async (
      workflow: GitWorkflowIntent["workflow"],
      title: string,
      agent?: AgentPlatform,
      choices?: Choices,
      targetBranch?: string,
    ) => {
      if (!environmentId) throw new Error("No environment selected");
      const release = claimTabLaunch(
        workflow === "pr.create" ? workflow : workflow + "-" + (agent ?? "default"),
        environmentId,
        scope,
      );
      if (!release) return null;
      const requestId = createUuid();
      const launch = begin(environmentId, "workflow-" + requestId, title);
      const target = { workflow, environmentId };
      try {
        const { installationId, namespace } = await api.getGitWorkflow(target);
        if (scope.disposed) throw new Error("The selected node disconnected");
        const model = choices?.initialAgentModel;
        let response: GitWorkflowSnapshot;
        try {
          response = await api.startGitWorkflow({
            ...target,
            installationId,
            namespace,
            requestId,
            ...(agent ? { agent } : {}),
            ...(model && model !== "default"
              ? {
                  model,
                  ...(choices?.initialReasoningEffort
                    ? { reasoning: choices.initialReasoningEffort }
                    : {}),
                }
              : {}),
            ...(choices?.initialFastMode !== undefined
              ? { fastMode: choices.initialFastMode }
              : {}),
            ...(targetBranch ? { targetBranch } : {}),
          });
        } catch (error) {
          // Recover only this request. Never submit a replacement on transport failure.
          const exact = await api.getGitWorkflow({ ...target, requestId }).catch(() => null);
          if (
            !exact?.operation ||
            exact.installationId !== installationId ||
            exact.operation.state === "failed"
          )
            throw error;
          response = exact;
        }
        const job = response.operation;
        if (
          response.installationId !== installationId ||
          !job ||
          job.dispatch === "rejected" ||
          job.state === "failed" ||
          job.state === "interrupted" ||
          job.state === "cancelled"
        )
          throw new Error("The backend could not start this workflow.");
        if (job.tabId) launch.settled(job.tabId);
        else launch.failed();
        release();
        return job;
      } catch (error) {
        launch.failed();
        release({ retryable: true });
        throw error;
      } finally {
        if (workflow === "pr.create") refresh((v) => v + 1);
      }
    },
    [api, scope, begin, environmentId],
  );
  return {
    launchGitWorkflow,
    createPrLaunchPending: pending?.scope === scope && pending.environmentId === environmentId,
    /** The node cannot start toolbar Git workflows until it is updated. */
    gitWorkflowsUnsupported: unsupported === scope,
  };
}
