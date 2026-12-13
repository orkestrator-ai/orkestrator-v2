import { isDeepStrictEqual } from "node:util";
import {
  getSettingsSaveCommand,
  saveWorkspaceSettingsCommand,
  type SettingsSaveSnapshot,
} from "@orkestrator/protocol/contract/domains/projects";
import type { ArgsOf } from "@orkestrator/protocol/contract/command";
import { environmentRenamedEvent } from "@orkestrator/protocol/contract/domains/events";
import { isPublicRequestId, isPublicNamespace } from "@orkestrator/protocol/public-api";
import { publicSettingDescriptor } from "@orkestrator/protocol/public-api-resources";
import { normalizeAgentSettings } from "@orkestrator/protocol/agent-settings";
import { parseAllowlistEntry } from "@orkestrator/protocol/network-allowlist";
import { isGitRemoteUrl } from "@orkestrator/protocol/git-remote-url";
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
import { reconcileOperation } from "./reconciler.js";
import { requiredId } from "./input.js";
import { validateValue } from "./actions-settings.js";
import type { OperationHandle, PublicActionContext } from "./types.js";

type Save = ArgsOf<typeof saveWorkspaceSettingsCommand>;
type Target = ArgsOf<typeof getSettingsSaveCommand>;
type Change = Save["changes"][number];
const metadata = new Set(["name", "gitUrl", "localPath", "icon"]);
const optional = new Set([
  "filesToCopy",
  "defaultPortMappings",
  "entryPort",
  "coordinatorOtherEnvironments",
  "icon",
  "localPath",
]);
const invalid = () => new Error("Invalid settings change");

function validate(kind: Save["kind"], { field, after: v, before }: Change) {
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
    if (!isDeepStrictEqual(actual, before)) throw new Error("revision-conflict");
  }
}

async function projectSave(
  command: CommandContext,
  id: string,
  changes: readonly Change[],
  values: Record<string, unknown>,
  handle: OperationHandle,
) {
  const project = changes.filter((c) => metadata.has(c.field));
  const config = changes.filter((c) => !metadata.has(c.field));
  const updates = (fields: Change[]) =>
    Object.fromEntries(fields.map(({ field }) => [field, values[field]]));
  await command.storage.updateProject(id, updates(project), {
    check: (current) => check(current, project),
    async commitConfig() {
      await command.storage.patchRepositorySettings(
        id,
        updates(config),
        config.filter((c) => values[c.field] === null).map((c) => c.field),
        (current) => check(current, config),
      );
      await handle.update({ stage: "repository-saved" });
    },
  });
  void command.runtime.diffStats.sync(command).catch(() => undefined);
  return {};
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

async function environmentSave(
  command: CommandContext,
  args: Save,
  values: Record<string, unknown>,
  handle: OperationHandle,
) {
  const { targetId: id, changes } = args;
  // Preserve outstanding effects when a different field is saved or the
  // user retries the network step alone. Only fixed outcomes reach receipts.
  const result: Record<string, string> = {};
  for (const key of ["ports", "branch", "network"]) {
    const prior = handle.current().result?.[key];
    if (typeof prior === "string") result[key] = prior;
  }
  if (!args.retryNetwork) {
    const updated = await command.storage.updateEnvironment(id, values, async (current) => {
      check(current, changes);
      if (runtimeBinding(current, command) !== handle.current().resolved?.runtimeBinding)
        throw new Error("revision-conflict");
      if (
        current.lifecycleOperation ||
        current.status === "creating" ||
        current.status === "stopping" ||
        (current.environmentType === "local" &&
          ("portMappings" in values || "allowedDomains" in values)) ||
        (current.networkAccessMode === "full" && "allowedDomains" in values)
      )
        throw invalid();
      if ("portMappings" in values)
        result.ports = current.containerId ? "rebuild-required" : "next-start";
      if (args.retryBranch) {
        if (
          renameIdentity(current) !== handle.current().resolved?.renameIdentity ||
          !(await canRetryBranchRename(current))
        ) {
          result.branch = "review";
          return false;
        }
        values.name = current.name;
      }
      if (typeof values.name === "string" && (args.retryBranch || values.name !== current.name)) {
        if (renameIdentity(current, values.name) !== handle.current().resolved?.renameIdentity)
          throw new Error("revision-conflict");
        await handle.update({ stage: "renaming" });
        const patch = await environmentRenamePatch(current, values.name, command);
        Object.assign(values, patch.updates);
        result.branch = patch.branchFailed ? "unconfirmed" : "applied";
      }
      return true;
    });
    if ("allowedDomains" in values) result.network = "pending";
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

async function execute(
  context: PublicActionContext,
  row: PublicOperationRecord,
  args: Save,
  values: Record<string, unknown>,
  previous: PublicOperationRecord | null,
) {
  const handle = operationHandle(row, context);
  const carried: Record<string, string> = {};
  if (args.kind === "environment" && previous) {
    const status = projectStatus(previous);
    if (previous.resolved?.runtimeBinding === row.resolved?.runtimeBinding) {
      if (status.ports) carried.ports = status.ports;
      if (status.branch === "unconfirmed" || status.branch === "review")
        carried.branch = status.branch;
      if (status.actions.includes("retry-network")) carried.network = "failed";
      else if (status.network === "rebuild-required" || status.network === "not-running")
        carried.network = status.network;
    }
  }
  await handle.update({ state: "running", stage: "saving", result: carried });
  try {
    const result: Record<string, string> =
      args.kind === "environment"
        ? await enqueueEnvironmentLifecycleOperation(args.targetId, context.command, () =>
            environmentSave(context.command, args, values, handle),
          )
        : await projectSave(context.command, args.targetId, args.changes, values, handle);
    const partial =
      result.network === "failed" || result.branch === "unconfirmed" || result.branch === "review";
    return await handle.update({
      state: partial ? "partial" : "succeeded",
      stage: "saved",
      result,
    });
  } catch (error) {
    const stage = handle.current().stage;
    const conflict = error instanceof Error && error.message === "revision-conflict";
    return handle.update({
      state: stage === "saving" ? "failed" : "partial",
      stage: conflict ? "conflict" : stage === "saving" ? "rejected" : stage,
    });
  }
}

function projectStatus(row: PublicOperationRecord): NonNullable<SettingsSaveSnapshot["operation"]> {
  const { ports, network, branch } = row.result ?? {};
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
      throw invalid();
    const values = Object.fromEntries(changes.map((c) => [c.field, validate(kind, c)]));
    const { context, ledger, action, scope, key, read, snapshot } = await owner(command, args);
    if (args.installationId !== context.installationId) throw invalid();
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
      throw invalid();
    const env = kind === "environment" ? await command.storage.getEnvironment(id) : null;
    if (retry && env && runtimeBinding(env, command) !== last?.resolved?.runtimeBinding)
      throw invalid();
    const projectId = kind === "project" ? id : env?.projectId;
    const binding =
      env && typeof values.name === "string"
        ? renameIdentity(env, values.name)
        : last?.resolved?.renameIdentity;
    if (!projectId) throw invalid();
    const { record, replayed } = await ledger.admitPublicOperation({
      authority: context.authority,
      action,
      scope,
      namespace,
      requestId,
      requestKey: key(requestId),
      fingerprint,
      generation: context.generation,
      ...(retry ? { expectedLatestOperationId: retry } : {}),
      resources: { projectId, ...(kind === "environment" ? { environmentId: id } : {}) },
      resolved: {
        ownerPid: process.pid,
        ownerStart: processStartIdentity(process.pid),
        ...(binding ? { renameIdentity: binding } : {}),
        ...(env ? { runtimeBinding: runtimeBinding(env, command) } : {}),
      },
    });
    return snapshot(replayed ? record : await execute(context, record, args, values, last));
  });
}
