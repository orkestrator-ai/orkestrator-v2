import type { BackendId } from "@orkestrator/protocol/federation";
import { useEffect } from "react";
import { toast } from "sonner";

import { createLogger, formatLogError } from "@/lib/logger";
import { useFederationScope } from "@/components/federation/FederationProvider";
import { reportFederatedActionError } from "@/components/federation/useFederatedEnvironmentActions";
import type { MachineView } from "@/lib/federation/aggregate";
import { environmentsClient } from "@orkestrator/protocol/contract/domains/environments";
import { domainApi } from "@/lib/node-scope/domains/domain-api";
import { routedBackendClient } from "@/lib/portal/routed-backend-client";
import { runOnOwner, checkLifecycle, type LifecycleKind } from "@/lib/portal/environment-work";
import {
  isSelectedEnvironmentReachable,
  isSelectedEnvironmentRunning,
  resolveSelectedEnvironments,
  type SelectedEnvironment,
} from "@/lib/federation/selected-environments";

import {
  claimSidebarAction,
  releaseSidebarAction,
  useSidebarActionStore,
} from "@/stores/sidebarActionStore";
import { useNodeScope } from "@/lib/node-scope/providers";
import { uiStore } from "@/stores/uiStore";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { nativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import type { Environment } from "@/types";

const log = createLogger("web.sidebar");

interface BulkAction {
  label: string;
  logEvent: "environment.stop-failed" | "environment.restart-failed" | "environment.delete-failed";
  local: (environmentId: string) => Promise<unknown>;
  kind: LifecycleKind;
}

/**
 * The sidebar's multi-selection and the actions on it. Each environment's action
 * goes to the machine that owns it, through the same path its own row uses. A
 * machine that is not reachable cannot take writes, so its environments are
 * skipped and the user is told.
 */
export function useSelectedEnvironmentActions({
  selectionIds,
  localEnvironments,
  machines,
  dockerAvailable,
  stopEnvironment,
  restartEnvironment,
  deleteEnvironment,
}: {
  selectionIds: readonly string[];
  localEnvironments: readonly Environment[];
  machines: readonly MachineView[];
  dockerAvailable: boolean;
  stopEnvironment: (environmentId: string) => Promise<unknown>;
  restartEnvironment: (environmentId: string) => Promise<unknown>;
  deleteEnvironment: (environmentId: string) => Promise<unknown>;
}) {
  const { portal } = useFederationScope();
  const pending = useSidebarActionStore((state) => state.pending);
  const deletingEnvironments = useEnvironmentStore((state) => state.deletingEnvironments);
  const selected = resolveSelectedEnvironments(
    selectionIds,
    localEnvironments,
    machines,
    deletingEnvironments,
  );

  // An environment deleted elsewhere leaves the selection, whichever machine it was on.
  const resolvedCount = selected.length;
  const scope = useNodeScope();
  const ui = scope.store(uiStore);
  useEffect(() => {
    if (resolvedCount === selectionIds.length) return;
    const { selectedEnvironmentIds, setMultiSelection } = ui.getState();
    const known = new Set(
      resolveSelectedEnvironments(
        selectedEnvironmentIds,
        localEnvironments,
        machines,
        deletingEnvironments,
      ).map((entry) => entry.selectionId),
    );
    setMultiSelection(selectedEnvironmentIds.filter((id) => known.has(id)));
  }, [deletingEnvironments, localEnvironments, machines, resolvedCount, selectionIds.length, ui]);

  const run = async (action: BulkAction, targets: readonly SelectedEnvironment[]) => {
    const available = targets.filter(isSelectedEnvironmentReachable);
    const skipped = targets.length - available.length;
    const reachable = available.filter((target) => claimSidebarAction(target.selectionId));
    if (skipped > 0) {
      toast.warning(
        `${action.label}: skipped ${skipped} ${skipped === 1 ? "environment" : "environments"} on unavailable machines`,
      );
    }
    // Group by captured owner. Local deletes keep their per-row UI cleanup and
    // project-home drain, each submitting its own durable delete request.
    const groups = new Map<BackendId | "", SelectedEnvironment[]>();
    for (const target of reachable) {
      const owner = target.remote?.ref.backendId ?? "";
      const group = groups.get(owner) ?? [];
      group.push(target);
      groups.set(owner, group);
    }
    const batches = new Map<string, ReturnType<typeof runOnOwner>>();
    // Followed to their end, as a row's own delete is.
    const deletions = new Map<string, Promise<Map<string, Promise<void>>>>();
    for (const [owner, group] of groups) {
      if (owner && action.kind === "delete")
        deletions.set(
          owner,
          import("@/components/federation/delete-federated-environment").then((module) =>
            module.deleteSelectedRows(portal, group),
          ),
        );
      if (action.kind === "delete" || (!owner && group.length === 1)) continue;
      const client = owner ? routedBackendClient(portal, owner) : scope.client;
      for (let offset = 0; offset < group.length; offset += 128) {
        const chunk = group.slice(offset, offset + 128);
        const ids = chunk.map((row) => row.remote?.ref.environmentId ?? row.selectionId);
        const submit = () => runOnOwner(domainApi(client, environmentsClient), action.kind, ids);
        // A batched restart holds every target's mounted tabs on its owner, as
        // a single row's restart does, so failed tabs re-adopt afterwards.
        const projections = action.kind === "restart" ? ownerProjections(owner) : undefined;
        const batch = projections
          ? projections.getState().withBackendRestarts(ids, submit)
          : submit();
        for (const row of chunk) batches.set(row.selectionId, batch);
      }
    }
    const report = (target: SelectedEnvironment, error: unknown) => {
      log.error(action.logEvent, {
        environmentId: target.remote?.ref.environmentId ?? target.selectionId,
        error: formatLogError(error),
      });
      if (!target.remote && batches.has(target.selectionId))
        toast.error(`${action.label} failed for ${target.name}`);
      if (target.remote) reportFederatedActionError(action.label, target.remote.machine, error);
    };
    await Promise.all(
      reachable.map(async (target) => {
        try {
          const deletion = await deletions.get(target.remote?.ref.backendId ?? "");
          if (deletion) return await deletion.get(target.selectionId);
          const batch = batches.get(target.selectionId);
          if (!batch) return await action.local(target.selectionId);
          const id = target.remote?.ref.environmentId ?? target.selectionId;
          checkLifecycle((await batch).find((row) => row.environmentId === id)?.operation ?? null);
        } catch (error) {
          // At once: another machine's deletion may be followed for an hour.
          report(target, error);
        } finally {
          releaseSidebarAction(target.selectionId);
        }
      }),
    );
  };

  const running = selected.filter((entry) => isSelectedEnvironmentRunning(entry, dockerAvailable));

  /** The projection store of the node that owns a batch: this window's or a remote's. */
  function ownerProjections(owner: BackendId | "") {
    if (!owner) return scope.store(nativeAgentProjectionStore);
    return getWindowScope()
      .nodeScopes.get()
      .find((node) => node.nodeId === owner && !node.disposed)
      ?.store(nativeAgentProjectionStore);
  }

  return {
    selected,
    canStopOrRestart: running.some(
      (entry) => !pending.has(entry.selectionId) && isSelectedEnvironmentReachable(entry),
    ),
    canDelete: selected.some(
      (entry) => !pending.has(entry.selectionId) && isSelectedEnvironmentReachable(entry),
    ),
    stopSelected: () =>
      run(
        {
          label: "Stop",
          logEvent: "environment.stop-failed",
          local: stopEnvironment,
          kind: "stop",
        },
        running,
      ),
    /** The running targets a restart confirmation captures and shows. */
    restartTargets: running,
    /** Restarts exactly the targets the confirmation displayed. */
    restartSelected: (targets: readonly SelectedEnvironment[] = running) =>
      run(
        {
          label: "Restart",
          logEvent: "environment.restart-failed",
          local: restartEnvironment,
          kind: "restart",
        },
        targets,
      ),
    deleteSelected: () =>
      run(
        {
          label: "Delete",
          logEvent: "environment.delete-failed",
          local: deleteEnvironment,
          kind: "delete",
        },
        selected,
      ),
  };
}
