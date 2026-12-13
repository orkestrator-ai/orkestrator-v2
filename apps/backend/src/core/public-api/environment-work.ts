import type { ArgsOf } from "@orkestrator/protocol/contract/command";
import {
  getEnvironmentWorkCommand,
  launchEnvironmentCommand,
  runEnvironmentLifecycleCommand,
  type createEnvironmentCommand,
  type ClientEnvironment,
  type EnvironmentAction,
  type EnvironmentWork,
} from "@orkestrator/protocol/contract/domains/environments";
import {
  MAX_INITIAL_PROMPT_ATTACHMENT_STORAGE_BYTES,
  serializedInitialPromptAttachmentBytes,
  toDurableInitialPromptAttachments,
} from "@orkestrator/protocol/initial-prompt-attachments";
import { isPublicRequestId } from "@orkestrator/protocol/public-api";
import type { CommandContext, CommandRegistrar, RegistryDependencies } from "../commands/index.js";
import {
  enqueueEnvironmentLifecycleOperation,
  startEnvironmentOnce,
  stopEnvironmentOnce,
} from "../commands/environment.js";
import { forkEnvironmentRecord } from "../commands/environment-fork.js";
import { toClientEnvironment } from "../commands/index.js";
import type { Environment } from "../models.js";
import { readProjectSetupRequirements } from "../project-setup-requirements.js";
import { processStartIdentity } from "../process-identity.js";
import { isInitialPromptImageAttachment, isPortMapping } from "../storage/index.js";
import { createPublicActionContext, runMutation } from "./dispatch.js";
import { isActiveRecord, operationStatus, requestKey } from "./operation-ledger.js";
import { ensureReconciler, reconcileOperation } from "./reconciler.js";
import type {
  ExecuteOutcome,
  MutationActionHandler,
  OperationHandle,
  PublicActionContext,
} from "./types.js";
import { runWithContinuation } from "./background.js";

type Create = (
  args: ArgsOf<typeof createEnvironmentCommand>,
  context: CommandContext,
  prepare?: (environment: Environment) => Promise<void>,
) => Promise<ClientEnvironment>;
type Launch = ArgsOf<typeof launchEnvironmentCommand>;
type Lifecycle = ArgsOf<typeof runEnvironmentLifecycleCommand>;

function target(kind: EnvironmentAction, id: string) {
  if (!id.trim() || id.length > 200 || id.includes("\0"))
    throw new Error("Invalid lifecycle target");
  return {
    action: kind === "restart" ? ("environment.start" as const) : (`environment.${kind}` as const),
    scope: `workspace:${kind}:${id}`,
  };
}

function ownerFields(kind: EnvironmentAction) {
  return {
    workspaceLifecycle: kind,
    ownerPid: process.pid,
    ownerStart: processStartIdentity(process.pid),
  };
}

async function snapshot(
  context: PublicActionContext,
  kind: EnvironmentAction,
  targetId: string,
  requestId?: string,
): Promise<EnvironmentWork | null> {
  const { scope, action } = target(kind, targetId);
  const ledger = context.command.storage.publicOperations;
  const row =
    requestId === undefined
      ? await ledger.latestPublicOperation(context.authority, action, scope)
      : await ledger.findPublicOperationByKey(
          requestKey(context.authority, action, scope, requestId),
        );
  if (!row) return null;
  const current = await reconcileOperation(row, context);
  const environmentId = current.resources.environmentId ?? null;
  const approval =
    isActiveRecord(current) &&
    current.stage === "setup" &&
    environmentId &&
    (await context.command.storage.getEnvironment(environmentId))?.setupApprovalRequired;
  return {
    ...operationStatus(current),
    ...(current.error ? { failure: current.error.message } : {}),
    kind,
    targetId,
    environmentId,
    actions: approval
      ? ["approve", "refresh"]
      : isActiveRecord(current)
        ? ["refresh"]
        : current.state === "succeeded"
          ? []
          : ["review"],
  };
}

function validateLaunch({ source, start }: Launch) {
  if (source.kind === "fork") return;
  const files = source.initialPromptAttachments;
  const agent = source.agentSettings.defaultAgent;
  if (
    !source.agentSettings.platforms[agent]?.mode ||
    (source.initialAgentPlatform && source.initialAgentPlatform !== agent)
  )
    throw new Error("Missing or inconsistent agent settings");
  if ((!start && source.pendingAgentLaunch) || (!source.pendingAgentLaunch && files.length))
    throw new Error("Opening an agent requires startup and its complete launch settings");
  if (
    files.length > 256 ||
    !files.every(isInitialPromptImageAttachment) ||
    serializedInitialPromptAttachmentBytes(files) > MAX_INITIAL_PROMPT_ATTACHMENT_STORAGE_BYTES
  )
    throw new Error("Initial prompt attachments are malformed or too large");
  if (!source.portMappings.every(isPortMapping)) throw new Error("Invalid port mapping");
}

async function createOrFork(
  args: Launch,
  context: CommandContext,
  operation: OperationHandle,
  create: Create,
) {
  const { source, environmentType } = args;
  const row = operation.current();
  const identity = {
    controlRequestId: `workspace:${row.operationId}`,
    controlRequestFingerprint: row.fingerprint,
  };
  async function prepare(env: Environment) {
    Object.assign(env, identity);
    env.launchRequest = {
      operationId: row.operationId,
      start: args.start,
      setup: await readProjectSetupRequirements(env.projectId, context),
    };
    if (source.kind === "create" && source.initialPromptAttachments.length) {
      env.initialPromptAttachments = toDurableInitialPromptAttachments(
        source.initialPromptAttachments,
      );
    }
    if (env.pendingAgentLaunch) env.startupLaunchGeneration = 1;
    // Reserve the new ID before the environment can become visible to a second client.
    await operation.update({ resources: { environmentId: env.id } });
  }
  if (source.kind === "fork") {
    const from = await context.storage.getEnvironment(source.environmentId);
    if (!from) throw new Error("Fork source no longer exists");
    return forkEnvironmentRecord(from, environmentType, context, { prepare });
  }
  const {
    initialPromptAttachments: _attachments,
    interactionMode,
    pendingAgentLaunch,
    ...fields
  } = source;
  return create(
    { ...fields, environmentType, promptLaunch: { interactionMode, pendingAgentLaunch } },
    context,
    prepare,
  );
}

export function registerEnvironmentWork(
  register: CommandRegistrar,
  dependencies: RegistryDependencies,
  create: Create,
) {
  async function owner(command: CommandContext, expected?: string) {
    const { instanceId } = await command.storage.previewServices.getPreviewBackendIdentity();
    if (expected !== undefined && expected !== instanceId)
      throw new Error("The owning installation changed. Refresh before continuing.");
    const context = createPublicActionContext(command, dependencies, {
      installationId: instanceId,
      generation: command.storage.getResourceGeneration(),
    });
    ensureReconciler(context);
    return context;
  }
  register(getEnvironmentWorkCommand, async ({ kind, targetId, requestId }, command) => {
    const context = await owner(command);
    return {
      installationId: context.installationId,
      namespace: (await command.storage.publicOperations.publicOperationNamespaces()).current,
      operation: await snapshot(context, kind, targetId, requestId),
    };
  });

  register(launchEnvironmentCommand, async (args, command) => {
    const context = await owner(command, args.installationId);
    const { source, start, environmentType } = args;
    const kind = source.kind;
    const id = source.kind === "create" ? source.projectId : source.environmentId;
    const { action, scope } = target(kind, id);
    const handler: MutationActionHandler = {
      kind: "mutation",
      action,
      parse() {
        validateLaunch(args);
        return { scope, value: null, intent: { source, start, environmentType } };
      },
      async prepare() {
        const projectId =
          source.kind === "create"
            ? source.projectId
            : (await command.storage.getEnvironment(id))?.projectId;
        if (!projectId || !(await command.storage.getProject(projectId)))
          throw new Error("Launch project no longer exists");
        return {
          resources: { projectId },
          resolved: {
            ...ownerFields(kind),
            start,
            agent: source.kind === "create" && source.pendingAgentLaunch,
          },
          async execute(operation) {
            await operation.update({ stage: kind === "create" ? "creating" : "forking" });
            const created = await createOrFork(args, command, operation, create);
            if (
              created.id !== operation.current().resources.environmentId ||
              (await command.storage.getEnvironment(created.id))?.launchRequest?.operationId !==
                operation.operationId
            )
              throw new Error("Launch ownership changed");
            const result = { environmentId: created.id };
            if (!start) return { state: "succeeded", resources: result, result };
            await operation.update({ stage: "starting", resources: result, result });
            return runWithContinuation(operation, context.invoke("start_environment", result), {
              graceMs: 0,
              runningStage: "starting",
              runningResult: result,
              onSuccess: () => ({ state: "running", stage: "setup", result }),
              onFailure: () => ({
                state: "failed",
                stage: "starting",
                error: {
                  code: "operation-failed",
                  message: "Startup failed. Review the environment.",
                },
              }),
            });
          },
        };
      },
    };
    const response = await runMutation(handler, {}, args, context);
    const environmentId = response.receipt?.resources.environmentId;
    if (!environmentId)
      throw new Error(
        response.ok ? "Launch in progress. Refresh the project." : response.error.message,
      );
    const environment = await command.storage.getEnvironment(environmentId);
    if (!environment) throw new Error("The created environment no longer exists");
    return toClientEnvironment(environment);
  });

  async function runOne(args: Lifecycle, id: string, context: PublicActionContext) {
    const { kind } = args;
    const { command } = context;
    const { scope, action } = target(kind, id);
    const handler: MutationActionHandler = {
      kind: "mutation",
      action,
      parse: () => ({ scope, value: null, intent: { kind, environmentIds: args.environmentIds } }),
      async prepare() {
        const environment = await command.storage.getEnvironment(id);
        return {
          resources: { environmentId: id, projectId: environment?.projectId },
          resolved: ownerFields(kind),
          background: args.background,
          async execute(operation): Promise<ExecuteOutcome> {
            const result = { environmentId: id };
            if (!environment)
              return {
                state: "failed",
                stage: "lookup",
                error: { code: "not-found", message: "Environment no longer exists" },
              };
            if (kind === "restart" || kind === "stop") {
              command.runtime.environments.invalidateStartDedupe(id);
              await enqueueEnvironmentLifecycleOperation(id, command, async () => {
                await operation.update({ stage: "stopping" });
                // stopEnvironmentOnce settles stopped runtime sessions before returning.
                await stopEnvironmentOnce(id, command, (key) =>
                  dependencies.extensionDiscoveryCache.invalidate(key),
                );
                await operation.update({ stage: "reconciling-sessions" });
                await command.storage.disconnectEnvironmentSessions(id);
                if (kind === "stop") return;
                await operation.update({ stage: "starting" });
                await startEnvironmentOnce(
                  id,
                  command,
                  dependencies.schedulePendingEnvironmentRename,
                );
              });
            } else {
              await operation.update({ stage: kind === "delete" ? "deleting" : "starting" });
              await context.invoke(`${kind}_environment`, result);
            }
            return kind === "start" || kind === "restart"
              ? { state: "running", stage: "setup", result }
              : { state: "succeeded", result };
          },
        };
      },
    };
    await runMutation(handler, {}, args, context);
    return snapshot(context, kind, id, args.requestId);
  }
  register(runEnvironmentLifecycleCommand, async (args, command) => {
    const ids = args.environmentIds;
    if (
      !isPublicRequestId(args.requestId) ||
      !ids.length ||
      ids.length > 128 ||
      new Set(ids).size !== ids.length
    )
      throw new Error("Invalid lifecycle selection");
    for (const id of ids) target(args.kind, id);
    const context = await owner(command, args.installationId);
    return Promise.all(
      ids.map(async (environmentId) => ({
        environmentId,
        operation: await runOne(args, environmentId, context).catch((error: unknown) => {
          if (ids.length === 1) throw error;
          return null;
        }),
      })),
    );
  });
}
