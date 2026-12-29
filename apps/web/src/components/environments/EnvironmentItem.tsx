import { memo, useCallback } from "react";
import { toast } from "sonner";
import { DesignEnvironmentDeletionNotice } from "@/components/design/DesignEnvironmentDeletionNotice";
import { useHoverTooltip } from "@/components/ui/hover-tooltip";
import { useFederationScope } from "@/components/federation/FederationProvider";
import { useDockerAvailability } from "@/contexts/DockerAvailabilityContext";
import { useEnvironmentChangeProjection } from "@/hooks/useChangeProjection";
import { useEnvironmentDisplayActivity } from "@/hooks/useEnvironmentDisplayActivity";
import { useEnvironmentPrMergeState } from "@/hooks/useEnvironmentNameSignal";
import { useLocalEnvironmentAvailable } from "@/hooks/useLocalEnvironmentAvailable";
import { getEnvironmentPortAddress } from "@/lib/environment-address";
import { isLocalDeletionRetryable } from "@/lib/federation/selected-environments";
import { openCoordinatorWorkTarget } from "@/lib/coordinator-work-navigation";
import { markUnreadWorkRead } from "@/lib/mark-unread-work-read";
import { mergePrControl } from "@/lib/merge-pr-control";
import { prefetchPaneLayout } from "@/lib/pane-layout-prefetch";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { backendForScope } from "@/lib/backend/scope-backend";
import { beginClipboardWrite } from "@/lib/clipboard-write-request";
import { writePendingText, writeText } from "@/lib/native/clipboard";
import { resolveEnvironmentAgentActivity } from "@/lib/environment-agent-activity";
import { hydrationFreshnessNotice } from "@/lib/view-freshness";
import { useBuildPipelineStore } from "@/stores/buildPipelineStore";
import { useEnvironmentDiffStore } from "@/stores/environmentDiffStore";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { useAppDialogStore } from "@/stores/appDialogStore";
import { useMergePrRequestStore } from "@/stores/mergePrRequestStore";
import type { Environment, EnvironmentType } from "@/types";
import { EnvironmentAgentSummary, LOCAL_AGENT_SUMMARY_SOURCE } from "./EnvironmentAgentSummary";
import { EnvironmentRow, type EnvironmentRowChanges } from "./EnvironmentRow";
import { localEnvironmentRowFacts } from "./environment-row-facts";

export { resolveEnvironmentAgentActivity };
export {
  EnvironmentChangeBadge,
  EnvironmentChangeSummary,
  EnvironmentMenuItems,
  type EnvironmentMenuItem,
} from "./EnvironmentRow";

interface EnvironmentItemProps {
  environment: Environment;
  isSelected: boolean;
  onSelect: (environmentId: string, modifiers?: { shiftKey?: boolean; metaKey?: boolean }) => void;
  onDelete: (environmentId: string) => void;
  onStart: (environmentId: string) => void;
  onStop: (environmentId: string) => void;
  onRestart: (environmentId: string) => void;
  onFork?: (environmentId: string, environmentType: EnvironmentType) => void;
  isMultiSelectMode?: boolean;
  isChecked?: boolean;
  /** Optional secondary label used by the flat activity view. */
  subtitle?: string;
}

function copyToClipboard(text: string, success: () => void, failure: string) {
  navigator.clipboard
    .writeText(text)
    .then(success)
    .catch(() => {
      toast.error(failure);
    });
}

/**
 * Copies the environment's opening prompt. A list row leaves a prompt no
 * launch can still read out (`hasInitialPrompt` stands in for it), so it is
 * read from the record on copy, inside the clipboard write
 * (`writePendingText`) so a browser keeps the click's user activation. A row
 * that holds its prompt copies it as before.
 */
function copyInitialPrompt(scope: NodeScope, environment: Environment): void {
  const isCurrent = beginClipboardWrite();
  const held = environment.initialPrompt?.trim();
  const write = held
    ? writeText(held, isCurrent)
    : writePendingText(
        backendForScope(scope)
          .getEnvironmentInitialPrompt(environment.id)
          .then((prompt) => {
            const text = prompt?.trim();
            if (!text) throw new Error("The environment has no initial prompt");
            return text;
          }),
        isCurrent,
      );
  void write.then(
    () => {
      if (isCurrent()) toast.success("Initial prompt copied to clipboard");
    },
    () => {
      if (isCurrent()) toast.error("Failed to copy initial prompt");
    },
  );
}

/**
 * A row of this window's own machine: the facts come from its full stores,
 * the drawing from `EnvironmentRow`, which other machines' rows share.
 */
export const EnvironmentItem = memo(function EnvironmentItem({
  environment,
  isSelected,
  onSelect,
  onDelete,
  onStart,
  onStop,
  onRestart,
  onFork,
  isMultiSelectMode = false,
  isChecked = false,
  subtitle,
}: EnvironmentItemProps) {
  const dockerAvailable = useDockerAvailability();
  const localCheckoutAvailable = useLocalEnvironmentAvailable(environment.projectId);
  // The row's environment is on the node of the scope it renders in.
  const scope = useScopesWithCommandFallback().scope;
  const nodeId = scope.nodeId;
  // The owning machine is named whenever this client can show several machines.
  const { boundMachine: windowMachine, supported: multiMachineClient } = useFederationScope();
  const boundMachine = multiMachineClient ? windowMachine : null;
  const { displayedActivityState, isRunning } = useEnvironmentDisplayActivity(environment);
  const deleting = useEnvironmentStore((s) => s.isDeleting(environment.id));
  const deletingStartedAt = useEnvironmentStore((s) => s.deletingStartedAt.get(environment.id));
  const deletionRetryable = useEnvironmentStore((s) =>
    isLocalDeletionRetryable(environment, s.deletingEnvironments),
  );
  // Its pull request is ready to merge or blocked by conflicts (pr-merge-readiness).
  const prMergeState = useEnvironmentPrMergeState(environment.id, environment);
  const buildPipeline = useBuildPipelineStore((s) => s.buildEnvironmentIds.has(environment.id));

  // The badge is the backend's `environment-net` projection — the same
  // measurement the Files → Changes rows page through. An older backend
  // answers no projection; only then does the legacy diff-stat mirror drive it.
  const changeProjection = useEnvironmentChangeProjection(environment.id);
  const diffStats = useEnvironmentDiffStore((s) =>
    changeProjection ? undefined : s.stats.get(environment.id),
  );
  const diffSyncStatus = useEnvironmentDiffStore((s) =>
    changeProjection ? "current" : s.syncStatus,
  );
  const changes: EnvironmentRowChanges | null = changeProjection
    ? { kind: "projection", projection: changeProjection }
    : diffStats
      ? {
          kind: "legacy",
          stats: diffStats,
          freshness: hydrationFreshnessNotice(diffSyncStatus, "change counts"),
        }
      : null;

  const facts = localEnvironmentRowFacts(environment, {
    deleting,
    deletingStartedAt,
    deletionRetryable,
    activity: displayedActivityState,
    running: isRunning,
    buildPipeline,
    prMergeState,
    machine: boundMachine,
    dockerAvailable,
    localCheckoutAvailable,
  });

  // The same rule as the Merge PR dialog's merge option.
  const mergePr = mergePrControl(environment, { dockerAvailable });
  const localAddress = getEnvironmentPortAddress(environment);
  const hasInitialPrompt =
    Boolean(environment.initialPrompt?.trim()) || environment.hasInitialPrompt === true;
  const tooltip = useHoverTooltip();

  const prefetchLayout = useCallback(
    () => prefetchPaneLayout(environment.id, scope),
    [environment.id, scope],
  );

  return (
    <EnvironmentRow
      facts={facts}
      selected={isSelected}
      subtitle={subtitle}
      multiSelect={{
        id: environment.id,
        active: isMultiSelectMode,
        checked: isChecked,
        // Toggle individual item selection (Cmd/Ctrl+Click behavior).
        onToggle: () => onSelect(environment.id, { metaKey: true }),
      }}
      // Reads the pane layout ahead of a likely open; never shown on its own.
      onIntent={isSelected ? undefined : prefetchLayout}
      onActivate={(modifiers, opening) => {
        onSelect(environment.id, modifiers);
        if (opening) {
          openCoordinatorWorkTarget(
            {
              ...opening,
              projectId: environment.projectId,
              environmentId: environment.id,
            },
            undefined,
            scope,
          );
        }
      }}
      actions={{
        // Opens the environment and then the action bar's own merge dialog,
        // exactly as clicking its Merge PR button would.
        ...(mergePr
          ? {
              mergePr: {
                disabled: mergePr.disabled,
                run: () => {
                  onSelect(environment.id);
                  useMergePrRequestStore.getState().requestMergePr(nodeId, environment.id);
                },
              },
            }
          : {}),
        markRead: () =>
          markUnreadWorkRead(
            environment.id,
            environment.lastActivityAt ?? null,
            backendForScope(scope),
            scope,
          ),
        // The dialog lives in `AppDialogHost`, not in this row: in the mobile
        // projects drawer the row unmounts with the drawer, and a modal opened
        // from inside the drawer would be trapped behind it.
        openSettings: () =>
          useAppDialogStore
            .getState()
            .open({ kind: "environment-settings", nodeId, environmentId: environment.id }),
        ...(localAddress
          ? {
              copyAddress: () =>
                copyToClipboard(
                  localAddress,
                  () => toast.success("Copied address", { description: localAddress }),
                  "Failed to copy address",
                ),
            }
          : {}),
        ...(hasInitialPrompt
          ? { copyInitialPrompt: () => copyInitialPrompt(scope, environment) }
          : {}),
        fork: (environmentType) => onFork?.(environment.id, environmentType),
        start: () => onStart(environment.id),
        stop: () => onStop(environment.id),
        // useEnvironments reports failures and rethrows for bulk callers.
        restart: () => void Promise.resolve(onRestart(environment.id)).catch(() => undefined),
        confirmDelete: () => onDelete(environment.id),
      }}
      changes={changes}
      tooltip={tooltip}
      tooltipDetails={environment}
      agentSummary={<EnvironmentAgentSummary environmentId={environment.id} open={tooltip.open} />}
      attentionSource={LOCAL_AGENT_SUMMARY_SOURCE}
      onOpenAttention={(tabId, interactionId) => {
        onSelect(environment.id);
        // Focuses the tab once the environment's layout has it, as a worker link does.
        if (tabId) {
          openCoordinatorWorkTarget(
            {
              type: "worker-tab",
              projectId: environment.projectId,
              environmentId: environment.id,
              tabId,
              interactionId,
            },
            undefined,
            scope,
          );
        }
      }}
      deleteNotice={(open) => (
        <DesignEnvironmentDeletionNotice environmentId={environment.id} open={open} />
      )}
    />
  );
});
