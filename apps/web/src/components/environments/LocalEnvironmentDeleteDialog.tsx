import { DesignEnvironmentDeletionNotice } from "@/components/design/DesignEnvironmentDeletionNotice";
import { useFederationScope } from "@/components/federation/FederationProvider";
import { useNodeScopeMachine } from "@/components/federation/useMachineViews";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import { useEnvironmentDisplayActivity } from "@/hooks/useEnvironmentDisplayActivity";
import type { Environment } from "@/types";
import { EnvironmentDeleteDialog } from "./EnvironmentDeleteDialog";
import { environmentDisplayName } from "./environment-row-model";

/**
 * The confirmation a row's Delete shows, for a control outside the row. It
 * says the same things as `EnvironmentRow`'s dialog for the same environment.
 * Mounted only while the confirmation is open.
 *
 * The environment belongs to the node of the scope the control renders in,
 * so the dialog names that node's machine: another node's toolbar must not
 * name the machine the window is connected to.
 */
export function LocalEnvironmentDeleteDialog({
  environment,
  onCancel,
  onConfirm,
}: {
  environment: Environment;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { supported: multiMachineClient } = useFederationScope();
  const machine = useNodeScopeMachine(useScopesWithCommandFallback().scope);
  const { isRunning } = useEnvironmentDisplayActivity(environment);
  const projectHome = environment.projectHome === true;
  return (
    <EnvironmentDeleteDialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      onConfirm={onConfirm}
      name={environmentDisplayName(environment.name, projectHome)}
      machineName={multiMachineClient ? (machine?.name ?? null) : null}
      projectHome={projectHome}
      local={environment.environmentType === "local"}
      running={isRunning}
      hasPullRequest={Boolean(environment.prUrl)}
      notice={<DesignEnvironmentDeletionNotice environmentId={environment.id} open />}
    />
  );
}
