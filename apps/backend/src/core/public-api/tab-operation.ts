import { isAgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type {
  TabActionKind,
  TabActionSnapshot,
} from "@orkestrator/protocol/contract/domains/native-sessions";
import { isPublicRequestId } from "@orkestrator/protocol/public-api";
import type { CommandContext, RegistryDependencies } from "../commands/index.js";
import { processStartIdentity } from "../process-identity.js";
import { createPublicActionContext } from "./dispatch.js";
import {
  intentFingerprint,
  operationStatus,
  requestKey,
  type PublicOperationRecord,
} from "./operation-ledger.js";
import { reconcileOperation } from "./reconciler.js";

interface Target {
  environmentId: string;
  tabId: string;
}
interface Admission extends Target {
  installationId: string;
  namespace: string;
  requestId: string;
}
export type Advance = (stage: string) => Promise<void>;
const owner = () => ({ ownerPid: process.pid, ownerStart: processStartIdentity(process.pid) });

export async function tabOperation(
  command: CommandContext,
  dependencies: RegistryDependencies,
  kind: TabActionKind,
  target: Target,
  startupGeneration?: number,
) {
  const { storage } = command;
  const { environmentId, tabId } = target;
  if ([environmentId, tabId].some((id) => !id.trim() || id.length > 256 || id.includes("\0")))
    throw new Error("Invalid tab identity");
  const installationId = (await storage.previewServices.getPreviewBackendIdentity()).instanceId;
  const context = createPublicActionContext(command, dependencies, {
    installationId,
    generation: storage.getResourceGeneration(),
  });
  const ledger = storage.publicOperations;
  const action =
    kind === "fork" ? "session.fork" : kind === "launch" ? "environment.launch" : "session.prompt";
  const scope =
    "workspace-tab:" + intentFingerprint(action, [installationId, environmentId, tabId]);
  const key = (id: string) => requestKey(context.authority, action, scope, id);
  const namespace = (await ledger.publicOperationNamespaces()).current;
  function snapshot(row?: PublicOperationRecord | null): TabActionSnapshot {
    return {
      installationId,
      namespace,
      operation: !row
        ? null
        : {
            ...operationStatus(row),
            tabId: kind === "fork" ? forkDestination(row) : tabId,
            actions:
              row.state === "running" || row.state === "admitted"
                ? ["refresh"]
                : row.stage === "adoption-pending"
                  ? ["finish-fork"]
                  : row.state === "succeeded"
                    ? []
                    : row.stage === "not-submitted"
                      ? ["review"]
                      : ["inspect"],
          },
    };
  }
  async function read(id?: string) {
    const row =
      id === undefined
        ? await ledger.latestPublicOperation(context.authority, action, scope, kind)
        : await ledger.findPublicOperationByKey(key(id));
    return snapshot(
      row && row.resolved?.kind === kind ? await reconcileOperation(row, context) : null,
    );
  }
  async function perform(
    row: PublicOperationRecord,
    work: (row: PublicOperationRecord, advance: Advance) => Promise<void>,
  ) {
    let current = row;
    async function write(stage: string, state: PublicOperationRecord["state"] = "running") {
      const updated = await ledger.updatePublicOperation(row.operationId, (old) =>
        old.revision !== current.revision
          ? null
          : {
              ...old,
              stage,
              state,
              ...(state === "running" ? {} : { completedAt: new Date().toISOString() }),
            },
      );
      if (
        !updated ||
        updated.revision! !== (current.revision ?? 0) + 1 ||
        updated.stage !== stage ||
        updated.state !== state
      )
        throw new Error("Tab action ownership changed");
      current = updated;
    }
    try {
      await write("preparing");
      await work(row, (stage) => write(stage));
      await write("submitted", "succeeded");
    } catch {
      const pending = kind === "fork" && ledger.pendingFork(row.operationId);
      const uncertain = ["dispatching", "launching", "forking", "adopting"].includes(current.stage);
      await write(
        pending ? "adoption-pending" : uncertain ? "inspect-before-retrying" : "not-submitted",
        uncertain ? "interrupted" : "failed",
      );
    }
    if (kind === "fork" && current.state === "succeeded")
      await ledger.savePendingFork(row.operationId, null);
    return snapshot(current);
  }
  async function start(
    args: Admission,
    work: Parameters<typeof perform>[1],
    options: { reclaimNotSubmitted?: boolean } = {},
  ) {
    if (args.installationId !== installationId || !isPublicRequestId(args.requestId))
      throw new Error("Invalid tab action identity");
    const { namespace: requested, requestId, ...intent } = args;
    const { record, replayed } = await ledger.admitPublicOperation({
      action,
      scope,
      authority: context.authority,
      requestId,
      namespace: requested,
      requestKey: key(requestId),
      fingerprint: intentFingerprint(action, { kind, intent }),
      generation: context.generation,
      resources: { environmentId, tabId },
      resolved: {
        kind,
        ...("agent" in args && isAgentPlatform(args.agent) ? { agent: args.agent } : {}),
        ...("sessionId" in args && "messageId" in args && kind !== "fork"
          ? { review: intentFingerprint(action, [args.sessionId, args.messageId]) }
          : {}),
        ...(startupGeneration === undefined ? {} : { startupGeneration }),
        ...owner(),
      },
    });
    if (!replayed) return perform(record, work);
    const row = await reconcileOperation(record, context);
    if (!options.reclaimNotSubmitted || row.stage !== "not-submitted") return snapshot(row);
    // The request provably stopped before its effect. Claim the same record
    // back, revision-checked, so exactly one caller runs it again.
    let claimed = false;
    const next = await ledger.updatePublicOperation(row.operationId, (old) => {
      if (old.revision !== row.revision || old.stage !== "not-submitted") return null;
      claimed = true;
      return {
        ...old,
        state: "running",
        stage: "reclaimed",
        completedAt: undefined,
        generation: context.generation,
        resolved: { ...old.resolved, ...owner() },
      };
    });
    return claimed && next ? perform(next, work) : snapshot(next);
  }
  async function finishFork(
    args: { operationId: string; installationId: string },
    work: Parameters<typeof perform>[1],
  ) {
    const lookup = await ledger.getPublicOperation(args.operationId);
    if (
      args.installationId !== installationId ||
      lookup.status !== "found" ||
      lookup.record.scope !== scope ||
      lookup.record.authority !== context.authority ||
      lookup.record.action !== "session.fork"
    )
      throw new Error("Fork receipt unavailable");
    const row = await reconcileOperation(lookup.record, context);
    if (row.stage !== "adoption-pending") return snapshot(row);
    // Adoption is idempotent. Claim only the recorded child and never call fork here.
    let claimed = false;
    const next = await ledger.updatePublicOperation(row.operationId, (old) => {
      if (old.revision !== row.revision || old.stage !== "adoption-pending") return null;
      claimed = true;
      return {
        ...old,
        state: "running",
        stage: "adopting",
        completedAt: undefined,
        generation: context.generation,
        resolved: { ...old.resolved, ...owner() },
      };
    });
    return claimed && next ? perform(next, work) : snapshot(next);
  }
  async function list() {
    const operations = [];
    for (const row of await ledger.recentTabActions(context.authority, environmentId)) {
      const current = await reconcileOperation(row, context);
      const operation = snapshot(current).operation;
      if (operation && row.resources.tabId)
        operations.push({
          ...operation,
          kind: row.resolved?.kind as TabActionKind,
          tabId: row.resources.tabId,
        });
    }
    return { installationId, operations };
  }
  return { start, read, finishFork, context, list };
}

export function forkDestination(row: PublicOperationRecord) {
  return "agent-fork-" + intentFingerprint("session.fork", row.operationId).slice(0, 24);
}
