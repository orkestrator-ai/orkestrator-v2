import {
  getGitWorkflowCommand,
  startGitWorkflowCommand,
  type GitWorkflowSnapshot,
  type GitWorkflowIntent,
} from "@orkestrator/protocol/contract/domains/projects";
import { assertWorkflowEligible } from "./actions-reviews.js";
import { PublicActionError } from "./errors.js";
import { requiredId } from "./input.js";
import { PUBLIC_ACTIONS, PUBLIC_API_SCHEMA_VERSION } from "@orkestrator/protocol/public-api";
import type { CommandContext, CommandRegistrar, RegistryDependencies } from "../commands/index.js";
import {
  createPublicActionContext,
  dispatchPublicAction,
  type PublicHandlerTable,
} from "./dispatch.js";
import {
  holdsEnvironmentReservation,
  isActiveRecord,
  operationStatus,
  requestKey,
  runTurnEnded,
} from "./operation-ledger.js";
import { ensureReconciler, reconcileOperation } from "./reconciler.js";
import type { PublicActionContext } from "./types.js";

async function snapshot(
  context: PublicActionContext,
  {
    environmentId,
    workflow,
    requestId,
  }: Pick<GitWorkflowIntent, "environmentId" | "workflow"> & { requestId?: string },
): Promise<GitWorkflowSnapshot> {
  requiredId({ environmentId }, "environmentId");
  const ledger = context.command.storage.publicOperations;
  const scope = "environment:" + environmentId;
  const saved =
    requestId === undefined
      ? await ledger.latestPublicOperation(context.authority, workflow, scope)
      : await ledger.findPublicOperationByKey(
          requestKey(context.authority, workflow, scope, requestId),
        );
  const row = saved && (await reconcileOperation(saved, context));
  // Availability follows the environment's current reservation, whichever
  // authority holds it and whichever receipt is shown, under the same rule
  // admission applies (`holdsEnvironmentReservation`). A review may run
  // beside another, so it never holds one.
  let holder = await ledger.environmentReservation(workflow, environmentId);
  if (holder && holder.operationId !== row?.operationId) {
    holder = await reconcileOperation(holder, context);
  } else if (holder && row) {
    holder = row;
  }
  const busy = holder !== null && holdsEnvironmentReservation(holder);
  const environment = await context.command.storage.getEnvironment(environmentId);
  let canStart = false;
  if (environment && !busy) {
    try {
      assertWorkflowEligible(workflow, environment);
      canStart = true;
    } catch (error) {
      if (!(error instanceof PublicActionError)) throw error;
    }
  }
  // An active run whose turn has ended (an unqualified provider's, or one
  // with no outcome record) is not polled: nothing is running for it.
  const live = row !== null && isActiveRecord(row) && !runTurnEnded(row.execution);
  return {
    canStart,
    busy,
    installationId: context.installationId,
    namespace: (await ledger.publicOperationNamespaces()).current,
    operation: row
      ? {
          ...operationStatus(row),
          tabId: row.resources.tabId ?? null,
          dispatch: row.dispatch?.state ?? null,
          execution: row.execution?.state ?? null,
          failure: row.error?.code ?? null,
          queued: row.dispatch?.state === "pending",
          completionActionArmed:
            typeof row.result?.completionActionArmed === "boolean"
              ? row.result.completionActionArmed
              : null,
          actions: [
            ...(live ? ["refresh" as const] : []),
            ...(canStart ? ["start" as const] : []),
            ...(row.dispatch?.state === "unknown" && row.dispatch.recoverable
              ? ["retry" as const, "discard" as const]
              : []),
            ...(row.resources.tabId ? ["inspect" as const] : []),
          ],
        }
      : null,
  };
}

/** The workspace admits only these four actions. The caller cannot pass an
 * authority, prompt, tab identity, completion hook or public action envelope. */
export function registerGitWorkflowCommands(
  register: CommandRegistrar,
  dependencies: RegistryDependencies,
  table: PublicHandlerTable,
) {
  async function owner(command: CommandContext) {
    const identity = await command.storage.previewServices.getPreviewBackendIdentity();
    const context = createPublicActionContext(command, dependencies, {
      installationId: identity.instanceId,
      generation: command.storage.getResourceGeneration(),
    });
    ensureReconciler(context);
    return context;
  }
  register(getGitWorkflowCommand, async (args, command) => snapshot(await owner(command), args));
  register(startGitWorkflowCommand, async (args, command) => {
    const { workflow, requestId, namespace, installationId, ...input } = args;
    const context = await owner(command);
    if (!requestId.trim() || !namespace.trim() || installationId !== context.installationId)
      throw new Error("Refresh Git workflow status before launching");
    const response = await dispatchPublicAction(
      table,
      {
        schemaVersion: PUBLIC_API_SCHEMA_VERSION,
        action: workflow,
        actionVersion: PUBLIC_ACTIONS[workflow].version,
        input,
        request: { requestId, namespace },
      },
      context,
    );
    if (!response.ok && (!response.receipt || response.receipt.state === "failed"))
      throw new Error(response.error.message);
    return snapshot(context, args);
  });
}
