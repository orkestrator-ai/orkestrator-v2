import { isDeepStrictEqual } from "node:util";
import {
  getSettingsSaveCommand,
  saveWorkspaceSettingsCommand,
  type SettingsSaveSnapshot,
} from "@orkestrator/protocol/contract/domains/projects";
import type { ArgsOf } from "@orkestrator/protocol/contract/command";
import { environmentRenamedEvent } from "@orkestrator/protocol/contract/domains/events";
import {
  isPublicRequestId,
  isPublicNamespace,
  type PublicErrorCode,
} from "@orkestrator/protocol/public-api";
import { publicSettingDescriptor } from "@orkestrator/protocol/public-api-resources";
import { normalizeAgentSettings } from "@orkestrator/protocol/agent-settings";
import { parseAllowlistEntry } from "@orkestrator/protocol/network-allowlist";
import { isReviewTestCoverageMode } from "@orkestrator/protocol/review-test-coverage";
import { isPipelineTestOrder } from "@orkestrator/protocol/pipeline-test-order";
import { isGitRemoteUrl } from "@orkestrator/protocol/git-remote-url";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import type { CommandContext, CommandRegistrar, RegistryDependencies } from "../commands/index.js";
import { currentRuntimeIdentity } from "../containers/lifecycle-service.js";
import { enqueueEnvironmentLifecycleOperation } from "../commands/environment.js";
import type { Environment } from "../models.js";
import { canRetryBranchRename, environmentRenamePatch } from "../commands/agent-support.js";
import { applyEnvironmentAllowedDomains } from "../containers/network.js";
import { sanitizeEnvironmentName } from "../storage/index.js";
import { processStartIdentity } from "../process-identity.js";
import { createPublicActionContext, operationHandle } from "./dispatch.js";
import {
  intentFingerprint,
  isActiveRecord,
  operationStatus,
  requestKey,
  type PublicOperationRecord,
} from "./operation-ledger.js";
import { holdSettingsRequest, reconcileOperation } from "./reconciler.js";
import { PublicActionError } from "./errors.js";
import { requiredId } from "./input.js";
import { validateValue } from "./actions-settings.js";
import type { OperationHandle, PublicActionContext } from "./types.js";

type Save = ArgsOf<typeof saveWorkspaceSettingsCommand>;
type Target = ArgsOf<typeof getSettingsSaveCommand>;
type Change = Save["changes"][number];
const log = createLogger("public-api");
const metadata = new Set(["name", "gitUrl", "localPath", "icon"]);
const optional = new Set([
  "filesToCopy",
  "defaultPortMappings",
  "entryPort",
  "coordinatorOtherEnvironments",
  "authorizedMerge",
  "reviewTestCoverage",
  "pipelineTestOrder",
  "icon",
  "localPath",
]);

const REJECTIONS = {
  invalid: "the value is not allowed",
  request: "the request is malformed",
  "environment-busy": "the environment is being created, stopped or rebuilt",
  "local-environment": "a local environment has no container ports or firewall",
  "full-network": "an environment with full network access has no allowlist",
  busy: "another save of these settings is still running",
  "retry-stale": "the save to retry is no longer the latest; refresh first",
  "runtime-changed": "the environment's container changed; refresh first",
  "not-found": "the target no longer exists",
} as const;
type Rejection = keyof typeof REJECTIONS;

/**
 * A save refused before admission: nothing was recorded or written, so the
 * client may correct the form and resubmit under a new request ID. Code
 * `settings-save-rejected` (`contract/ipc-error.ts`).
 */
export class SettingsSaveRejectedError extends Error {
  readonly code = "settings-save-rejected" as const;
  readonly details: { reason: Rejection; field?: string };
  constructor(reason: Rejection, field?: string) {
    super(`Invalid settings change${field ? ` to ${field}` : ""}: ${REJECTIONS[reason]}`);
    this.name = "SettingsSaveRejectedError";
    this.details = { reason, ...(field && field.length <= 64 ? { field } : {}) };
  }
}
const invalid = (field?: string) => new SettingsSaveRejectedError("invalid", field);
const conflict = () => new Error("revision-conflict");
const runtimeChanged = () => new SettingsSaveRejectedError("runtime-changed");

function validate(kind: Save["kind"], change: Change) {
  try {
    return validateValueOf(kind, change);
  } catch {
    throw invalid(typeof change.field === "string" ? change.field : undefined);
  }
}

function validateValueOf(kind: Save["kind"], { field, after: v, before }: Change) {
  if (before === undefined || v === undefined) throw invalid();
  if (field === "name") {
    if (typeof v !== "string" || !v.trim() || v.length > 100) throw invalid();
    return kind === "project" ? v.trim() : sanitizeEnvironmentName(v);
  }
  if (field === "agentSettings") {
    if (v === null) return null;
    if (!isDeepStrictEqual(v, normalizeAgentSettings(v))) throw invalid();
    return v;
  }
  if (kind === "project") {
    if (v === null && optional.has(field)) return null;
    if (field === "gitUrl" && typeof v === "string" && isGitRemoteUrl(v)) return v;
    if ((field === "icon" || field === "localPath") && typeof v === "string" && !v.includes("\0"))
      return v;
    if (field === "authorizedMerge" && (v === "off" || v === "on-request" || v === "autonomous"))
      return v;
    if (field === "reviewTestCoverage" && isReviewTestCoverageMode(v)) return v;
    if (field === "pipelineTestOrder" && isPipelineTestOrder(v)) return v;
    if (field === "coordinatorOtherEnvironments" && typeof v === "boolean") return v;
    if (
      ![
        "defaultBranch",
        "prBaseBranch",
        "filesToCopy",
        "defaultPortMappings",
        "entryPort",
      ].includes(field)
    )
      throw invalid();
  } else if (field === "allowedDomains") {
    if (
      !Array.isArray(v) ||
      v.length > 512 ||
      !v.every((x) => typeof x === "string" && parseAllowlistEntry(x))
    )
      throw invalid();
    return v;
  } else if (field !== "portMappings") throw invalid();
  const descriptor = publicSettingDescriptor(kind, field);
  if (!descriptor) throw invalid();
  const value = validateValue(descriptor, v);
  if (Array.isArray(value)) {
    const keys = value
      .map((item) => (typeof item === "string" ? item.toLowerCase() : item.hostPort))
      .filter(Boolean);
    if (new Set(keys).size !== keys.length) throw invalid();
  }
  return value;
}

function check(current: object, changes: readonly Change[]) {
  for (const { field, before } of changes) {
    const actual = (current as Record<string, unknown>)[field] ?? null;
    if (!isDeepStrictEqual(actual, before)) throw conflict();
  }
}

/**
 * What the running save has established so far. Kept in memory as well as in
 * the ledger: a failed ledger write must not hide an effect that happened.
 * `stage` moves only once the step it names has taken effect, or (for
 * `renaming`) once its outcome is no longer certain.
 */
type Progress = { stage: string; result: Record<string, string> };

async function projectSave(
  command: CommandContext,
  id: string,
  changes: readonly Change[],
  values: Record<string, unknown>,
  handle: OperationHandle,
  progress: Progress,
) {
  const project = changes.filter((c) => metadata.has(c.field));
  const config = changes.filter((c) => !metadata.has(c.field));
  const updates = (fields: Change[]) =>
    Object.fromEntries(fields.map(({ field }) => [field, values[field]]));
  await command.storage.updateProject(id, updates(project), {
    check: (current) => check(current, project),
    async commitConfig() {
      if (config.length) {
        // Recorded before the write: a crash after it leaves evidence that the
        // repository settings may have changed.
        await handle.update({ stage: "saving-repository" });
        await command.storage.patchRepositorySettings(
          id,
          updates(config),
          config.filter((c) => values[c.field] === null).map((c) => c.field),
          (current) => check(current, config),
        );
      }
      progress.stage = "repository-saved";
      await handle.update({ stage: "repository-saved" });
    },
  });
  progress.stage = "saved";
  void command.runtime.diffStats.sync(command).catch(() => undefined);
  return progress.result;
}

// Bind recovery to this checkout, stored source ref and intended display
// name. The ledger retains no paths, remote URLs or branch names.
function renameIdentity(env: Environment, name = env.name) {
  return intentFingerprint("environment.rename", [
    env.id,
    env.branch,
    env.branchRevision ?? 0,
    name,
    env.worktreePath ?? null,
    env.containerId ?? null,
  ]);
}

function runtimeBinding(env: Environment, command: CommandContext) {
  const runtime = currentRuntimeIdentity(env, command);
  return intentFingerprint("environment.config.set", [
    runtime?.containerId ?? null,
    runtime?.runtimeGeneration ?? 0,
  ]);
}

/** Why `env` cannot take these values now, or null. Checked before admission and again under the lease. */
function environmentRefusal(env: Environment, values: Record<string, unknown>): Rejection | null {
  if (env.lifecycleOperation || env.status === "creating" || env.status === "stopping")
    return "environment-busy";
  if (env.environmentType === "local" && ("portMappings" in values || "allowedDomains" in values))
    return "local-environment";
  if (env.networkAccessMode === "full" && "allowedDomains" in values) return "full-network";
  return null;
}

async function environmentSave(
  command: CommandContext,
  args: Save,
  values: Record<string, unknown>,
  handle: OperationHandle,
  progress: Progress,
) {
  const { targetId: id, changes } = args;
  // Outstanding effects carried from the predecessor stay unless this save
  // settles them. Only fixed outcomes reach receipts.
  const result = progress.result;
  const admitted = handle.current().resolved ?? {};
  // Runs in the environment's lifecycle queue, so a rebuild queued ahead of
  // this save has already finished: refuse a runtime that is not the one the
  // request was admitted against, before any effect.
  const before = await command.storage.getEnvironment(id);
  if (!before) throw new SettingsSaveRejectedError("not-found");
  if (runtimeBinding(before, command) !== admitted.runtimeBinding) throw runtimeChanged();
  if (!args.retryNetwork) {
    check(before, changes);
    const refusal = environmentRefusal(before, values);
    if (refusal) throw new SettingsSaveRejectedError(refusal);
    let rename: Awaited<ReturnType<typeof environmentRenamePatch>> | null = null;
    if (args.retryBranch) {
      if (
        renameIdentity(before) !== admitted.renameIdentity ||
        !(await canRetryBranchRename(before))
      ) {
        result.branch = "review";
        return result;
      }
      values.name = before.name;
    }
    const name = typeof values.name === "string" ? values.name : null;
    if (name !== null && (args.retryBranch || name !== before.name)) {
      if (renameIdentity(before, name) !== admitted.renameIdentity) throw conflict();
      await handle.update({ stage: "renaming" });
      progress.stage = "renaming";
      // Git and remote I/O run outside the shared environments lease; the
      // lifecycle queue orders them against this environment's other work.
      rename = await environmentRenamePatch(before, name, command);
      result.branch = rename.branchFailed ? "unconfirmed" : "applied";
    }
    const updated = await command.storage.updateEnvironment(
      id,
      { ...values, ...rename?.updates },
      (current) => {
        try {
          check(current, changes);
          if (runtimeBinding(current, command) !== admitted.runtimeBinding) throw runtimeChanged();
          const refusal = environmentRefusal(current, values);
          if (refusal) throw new SettingsSaveRejectedError(refusal);
          if (
            rename &&
            name !== null &&
            renameIdentity(current, name) !== renameIdentity(before, name)
          )
            throw conflict();
        } catch (error) {
          // The checkout may already carry the new branch name while the
          // record keeps the old one.
          if (rename && !rename.branchFailed) result.branch = "review";
          throw error;
        }
        return true;
      },
    );
    if ("portMappings" in values)
      result.ports = updated.containerId ? "rebuild-required" : "next-start";
    if ("allowedDomains" in values) result.network = "pending";
    progress.stage = "configuration-saved";
    await handle.update({ stage: "configuration-saved", result });
    if ("name" in values) {
      command.emit(environmentRenamedEvent, {
        environment_id: id,
        new_name: updated.name,
        new_branch: updated.branch,
      });
      void command.runtime.prMonitor.sync(command).catch(() => undefined);
    }
  }
  if ("allowedDomains" in values || args.retryNetwork) {
    progress.stage = "applying-network";
    await handle.update({ stage: "applying-network", result });
    // The existing serialized apply reads the latest configuration and probes
    // the effective policy first. A retry never replays the edit or Git rename.
    result.network = await applyEnvironmentAllowedDomains(id, command).then(
      (r) => r.kind,
      () => "failed",
    );
  }
  return result;
}

/** Outstanding effects of the predecessor that this save does not settle. */
function carriedEffects(
  row: PublicOperationRecord,
  previous: PublicOperationRecord | null,
): Record<string, string> {
  const carried: Record<string, string> = {};
  if (!previous) return carried;
  const status = projectStatus(previous);
  // A branch warning concerns the checkout, which a rebuild keeps.
  if (status.branch === "unconfirmed" || status.branch === "review") carried.branch = status.branch;
  else if (previous.stage === "renaming" && previous.state !== "succeeded")
    // Interrupted between the Git rename and the record: nothing reconciled
    // the checkout since.
    carried.branch = "review";
  if (previous.resolved?.runtimeBinding === row.resolved?.runtimeBinding) {
    if (status.ports) carried.ports = status.ports;
    if (status.actions.includes("retry-network")) carried.network = "failed";
    else if (status.network === "rebuild-required" || status.network === "not-running")
      carried.network = status.network;
  }
  return carried;
}

/** A fixed, content-free reason for the receipt. Unexpected errors are logged, not stored. */
function failureOf(
  error: unknown,
  operationId: string,
): { code: PublicErrorCode; message: string } {
  const message = error instanceof Error ? error.message : "";
  if (message === "revision-conflict")
    return { code: "revision-conflict", message: "Another client changed a field you edited" };
  if (error instanceof SettingsSaveRejectedError)
    return {
      code: error.details.reason === "runtime-changed" ? "target-mismatch" : "invalid-input",
      message: REJECTIONS[error.details.reason],
    };
  if (message.startsWith("Duplicate project URL"))
    return { code: "invalid-input", message: "Another project already uses this Git URL" };
  if (message.startsWith("Project icon must be"))
    return { code: "invalid-input", message: "The icon must be a small PNG, JPEG, WebP or GIF" };
  if (message === "Git URL cannot be empty")
    return { code: "invalid-input", message: "The Git URL cannot be empty" };
  if (error instanceof Error && error.name === "ProjectRemovalInProgressError")
    return { code: "busy", message: "The project is being removed" };
  if (/^(Project|Environment) not found/.test(message))
    return { code: "not-found", message: REJECTIONS["not-found"] };
  log.warn("settings-save.failed", { operationId, error: formatLogError(error) });
  return { code: "operation-failed", message: "The save failed; see the backend log" };
}

async function execute(
  context: PublicActionContext,
  row: PublicOperationRecord,
  args: Save,
  values: Record<string, unknown>,
  previous: PublicOperationRecord | null,
) {
  const handle = operationHandle(row, context);
  const progress: Progress = {
    stage: "saving",
    result: args.kind === "environment" ? carriedEffects(row, previous) : {},
  };
  try {
    await handle.update({ state: "running", stage: "saving", result: { ...progress.result } });
  } catch (error) {
    // Nothing ran. Settle the admission so it cannot keep the target busy; if
    // the ledger refuses this too, the reconciler settles the row once this
    // request is no longer held (`holdSettingsRequest`).
    log.warn("settings-save.start-failed", {
      operationId: row.operationId,
      error: formatLogError(error),
    });
    return handle.update({
      state: "failed",
      stage: "rejected",
      error: {
        code: "operation-failed",
        message: "The save could not start; nothing was saved",
      },
    });
  }
  try {
    const result: Record<string, string> =
      args.kind === "environment"
        ? await enqueueEnvironmentLifecycleOperation(args.targetId, context.command, () =>
            environmentSave(context.command, args, values, handle, progress),
          )
        : await projectSave(context.command, args.targetId, args.changes, values, handle, progress);
    const partial =
      result.network === "failed" || result.branch === "unconfirmed" || result.branch === "review";
    progress.stage = "saved";
    return await handle.update({
      state: partial ? "partial" : "succeeded",
      stage: "saved",
      result: { ...result },
    });
  } catch (error) {
    const started = progress.stage !== "saving";
    const failure = failureOf(error, row.operationId);
    const stage = started
      ? progress.stage
      : failure.code === "revision-conflict"
        ? "conflict"
        : failure.code === "target-mismatch"
          ? "runtime-changed"
          : "rejected";
    // Carried effects stay in the result, so their retry actions survive a
    // save that was refused before it changed anything.
    return handle.update({
      state: started ? "partial" : "failed",
      stage,
      result: { ...progress.result },
      error: failure,
    });
  }
}

function projectStatus(row: PublicOperationRecord): NonNullable<SettingsSaveSnapshot["operation"]> {
  const { ports, network, branch } = row.result ?? {};
  const error = row.error ? { code: row.error.code, message: row.error.message } : undefined;
  const actions: Array<NonNullable<SettingsSaveSnapshot["operation"]>["actions"][number]> = [];
  if (isActiveRecord(row)) actions.push("refresh");
  else {
    if (network === "failed" || network === "pending" || row.stage === "applying-network")
      actions.push("retry-network");
    if (branch === "unconfirmed" && row.stage !== "renaming") actions.push("retry-branch");
    if (row.state !== "succeeded") actions.push("review");
  }
  return {
    ...operationStatus(row),
    actions,
    ...(typeof ports === "string" ? { ports } : {}),
    ...(typeof network === "string" ? { network } : {}),
    ...(typeof branch === "string" ? { branch } : {}),
    ...(error ? { error } : {}),
  };
}

export function registerSettingsCommands(
  register: CommandRegistrar,
  dependencies: RegistryDependencies,
) {
  async function owner(command: CommandContext, target: Target) {
    const id = requiredId(target, "targetId");
    const { instanceId: installationId } =
      await command.storage.previewServices.getPreviewBackendIdentity();
    const context = createPublicActionContext(command, dependencies, {
      installationId,
      generation: command.storage.getResourceGeneration(),
    });
    const ledger = command.storage.publicOperations;
    const action = target.kind === "project" ? "project.config.set" : "environment.config.set";
    const scope = `settings:${target.kind}:${id}`;
    const namespace = (await ledger.publicOperationNamespaces()).current;
    const key = (requestId: string) => requestKey(context.authority, action, scope, requestId);
    async function read(requestId?: string) {
      const row = requestId
        ? await ledger.findPublicOperationByKey(key(requestId))
        : await ledger.latestPublicOperation(context.authority, action, scope);
      return row ? await reconcileOperation(row, context) : null;
    }
    function snapshot(row: PublicOperationRecord | null): SettingsSaveSnapshot {
      return { installationId, namespace, operation: row ? projectStatus(row) : null };
    }
    return { context, ledger, action, scope, key, read, snapshot } as const;
  }
  register(getSettingsSaveCommand, async (args, command) => {
    const { read, snapshot } = await owner(command, args);
    const row = await read(args.requestId);
    if (row && args.kind === "environment" && !args.requestId && !isActiveRecord(row)) {
      const env = await command.storage.getEnvironment(args.targetId);
      if (!env || runtimeBinding(env, command) !== row.resolved?.runtimeBinding) {
        // A historical receipt says what happened on the old runtime. It
        // cannot establish what ports or firewall its replacement enforces.
        return snapshot({ ...row, result: {}, stage: "runtime-changed" });
      }
    }
    return snapshot(row);
  });
  register(saveWorkspaceSettingsCommand, async (args, command) => {
    const { targetId: id, kind, changes, requestId, namespace, retryNetwork, retryBranch } = args;
    const retry = retryNetwork ?? retryBranch;
    if (
      !isPublicRequestId(requestId) ||
      !isPublicNamespace(namespace) ||
      changes.length > 11 ||
      new Set(changes.map((c) => c.field)).size !== changes.length ||
      (retryNetwork !== undefined && retryBranch !== undefined) ||
      (retry !== undefined && (!retry || kind !== "environment" || changes.length))
    )
      throw new SettingsSaveRejectedError("request");
    const values = Object.fromEntries(changes.map((c) => [c.field, validate(kind, c)]));
    const { context, ledger, action, scope, key, read, snapshot } = await owner(command, args);
    if (args.installationId !== context.installationId)
      throw new SettingsSaveRejectedError("request");
    const fingerprint = intentFingerprint(action, {
      changes: [...changes].sort((a, b) => a.field.localeCompare(b.field)),
      retryNetwork: retryNetwork ?? null,
      retryBranch: retryBranch ?? null,
      installationId: context.installationId,
    });
    const prior = await read(requestId);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new Error("Request ID already used");
      return snapshot(prior);
    }
    const last = await read();
    if (
      retry &&
      (!last ||
        last.operationId !== retry ||
        !projectStatus(last).actions.includes(retryNetwork ? "retry-network" : "retry-branch"))
    )
      throw new SettingsSaveRejectedError("retry-stale");
    const env = kind === "environment" ? await command.storage.getEnvironment(id) : null;
    if (kind === "environment" && !env) throw new SettingsSaveRejectedError("not-found");
    if (retry && env && runtimeBinding(env, command) !== last?.resolved?.runtimeBinding)
      throw runtimeChanged();
    if (env && !retryNetwork) {
      const refusal = environmentRefusal(env, values);
      if (refusal) throw new SettingsSaveRejectedError(refusal);
    }
    const projectId = kind === "project" ? id : env?.projectId;
    const binding =
      env && typeof values.name === "string"
        ? renameIdentity(env, values.name)
        : last?.resolved?.renameIdentity;
    if (!projectId) throw new SettingsSaveRejectedError("not-found");
    const live = key(requestId);
    // Registered before admission: the reconciler settles a row of this
    // process only once nothing here will.
    const release = holdSettingsRequest(live);
    try {
      const { record, replayed, predecessor } = await ledger
        .admitPublicOperation({
          authority: context.authority,
          action,
          scope,
          namespace,
          requestId,
          requestKey: live,
          fingerprint,
          generation: context.generation,
          withPredecessor: true,
          ...(retry ? { expectedLatestOperationId: retry } : {}),
          resources: { projectId, ...(kind === "environment" ? { environmentId: id } : {}) },
          resolved: {
            ownerPid: process.pid,
            ownerStart: processStartIdentity(process.pid),
            ...(binding ? { renameIdentity: binding } : {}),
            ...(env ? { runtimeBinding: runtimeBinding(env, command) } : {}),
          },
        })
        .catch((error: unknown) => {
          // Refused under the lease: nothing was recorded.
          if (error instanceof PublicActionError && error.code === "busy")
            throw new SettingsSaveRejectedError("busy");
          if (error instanceof PublicActionError && error.code === "revision-conflict")
            throw new SettingsSaveRejectedError("retry-stale");
          throw error;
        });
      if (replayed) return snapshot(record);
      // The predecessor is read under the admission lease. A copy read
      // earlier can miss a save that finished in between, and carrying from
      // it would drop that save's outstanding retry.
      const previous = predecessor ? await reconcileOperation(predecessor, context) : null;
      return snapshot(await execute(context, record, args, values, previous));
    } finally {
      release();
    }
  });
}
