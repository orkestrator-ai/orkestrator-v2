import { randomUUID } from "node:crypto";
import {
  getProjectRemovalCommand,
  startProjectRemovalCommand,
  removeProjectCommand,
  type ProjectRemovalSnapshot,
} from "@orkestrator/protocol/contract/domains/projects";
import { PUBLIC_ACTIONS, PUBLIC_API_SCHEMA_VERSION } from "@orkestrator/protocol/public-api";
import type { CommandContext, CommandRegistrar, RegistryDependencies } from "../commands/index.js";
import {
  createPublicActionContext,
  dispatchPublicAction,
  type PublicHandlerTable,
} from "./dispatch.js";
import {
  isActiveRecord,
  operationStatus,
  requestKey,
  type PublicOperationRecord,
} from "./operation-ledger.js";
import { reconcileOperation } from "./reconciler.js";
import { removalReviewToken } from "./actions-projects.js";

// Project only fixed fields, including when reading older rows with names or error prose.
function progress(row: PublicOperationRecord): ProjectRemovalSnapshot["operation"] {
  const summary = row.result?.environments as
    | {
        total: number;
        deleted: number;
        failed: number;
        results: { environmentId: string; state: "failed" | "deleted" }[];
        omitted: number;
      }
    | undefined;
  const results = (summary?.results ?? []).map(({ environmentId, state }) => ({
    environmentId,
    state,
  }));
  return {
    ...operationStatus(row),
    actions: isActiveRecord(row) ? ["refresh"] : row.state === "succeeded" ? [] : ["review"],
    total: summary?.total ?? Number(row.resolved?.environmentCount ?? 0),
    deleted: summary?.deleted ?? 0,
    failed: summary?.failed ?? 0,
    omitted: summary?.omitted ?? 0,
    results:
      typeof row.result?.current === "string"
        ? [...results, { environmentId: row.result.current, state: "unknown" }]
        : results,
  };
}

/** Fixed workspace adapters. Neither arbitrary operator actions nor caller-supplied authority. */
export function registerProjectRemovalCommands(
  register: CommandRegistrar,
  dependencies: RegistryDependencies,
  table: PublicHandlerTable,
) {
  async function owner(command: CommandContext) {
    const identity = await command.storage.previewServices.getPreviewBackendIdentity();
    return createPublicActionContext(command, dependencies, {
      installationId: identity.instanceId,
      generation: command.storage.getResourceGeneration(),
    });
  }
  register(getProjectRemovalCommand, async ({ projectId, requestId }, command) => {
    const context = await owner(command);
    const { storage } = command;
    const ledger = storage.publicOperations;
    const scope = `project:${projectId}`;
    const row =
      requestId === undefined
        ? await ledger.latestPublicOperation(context.authority, "project.remove", scope)
        : await ledger.findPublicOperationByKey(
            requestKey(context.authority, "project.remove", scope, requestId),
          );
    const operation = row ? progress(await reconcileOperation(row, context)) : null;
    const project = await storage.getProject(projectId);
    const environments = project ? await storage.getEnvironmentsByProject(projectId) : [];
    return {
      installationId: context.installationId,
      operation,
      review:
        !project || operation?.actions.includes("refresh")
          ? null
          : {
              token: removalReviewToken(context, project, environments),
              namespace: (await ledger.publicOperationNamespaces()).current,
              count: environments.length,
              home: environments.some((env) => env.projectHome),
            },
    };
  });
  async function submit(
    command: CommandContext,
    projectId: string,
    requestId: string,
    reviewed?: { namespace: string; token: string },
  ) {
    const response = await dispatchPublicAction(
      table,
      {
        schemaVersion: PUBLIC_API_SCHEMA_VERSION,
        action: "project.remove",
        actionVersion: PUBLIC_ACTIONS["project.remove"].version,
        input: { projectId, ...(reviewed ? { cascade: true, reviewToken: reviewed.token } : {}) },
        request: { requestId, namespace: reviewed?.namespace },
      },
      await owner(command),
    );
    if (!response.ok && !(reviewed && response.receipt)) throw new Error(response.error.message);
    if (!response.receipt) throw new Error("Missing project removal receipt");
    return response.receipt.operationId;
  }
  register(startProjectRemovalCommand, (args, command) =>
    submit(command, args.projectId, args.requestId, args),
  );
  // Legacy clients never grant a cascade. Keep their synchronous void result.
  register(removeProjectCommand, async ({ projectId }, command) => {
    await submit(command, projectId, randomUUID());
  });
}
