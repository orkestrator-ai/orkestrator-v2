import { AGENT_MAIL_MAX_BODY_BYTES } from "@orkestrator/protocol/agent-mail";
import { MAX_ENVIRONMENT_DELETIONS } from "@orkestrator/protocol/coordinator";
import { isBackendId } from "@orkestrator/protocol/federation";
import { repositoryHint } from "@orkestrator/protocol/node-summaries";
import { mapWithConcurrency } from "../environments/process-usage.js";
import type { Environment } from "../models.js";
import type { StorageService } from "../storage/index.js";
import type {
  DeletionResult,
  NodeActionRequest,
  NodeActionTarget,
} from "./node-action-requests.js";
import { NodeOutcomeUnknownError } from "./node-link.js";
import type { NodePortal } from "./node-portal.js";
import type { NodeService } from "./node-service.js";

interface Context {
  storage: StorageService;
  nodes: NodeService;
  portal: NodePortal;
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
}

interface Address {
  nodeId: string;
  environmentId: string;
}

function addresses(input: unknown[]): Address[] {
  if (input.length < 2 || input.length > MAX_ENVIRONMENT_DELETIONS)
    throw new Error("A deletion batch needs 2 to 64 environments.");
  const seen = new Set<string>();
  return input.map((value) => {
    const { nodeId, environmentId } = (value ?? {}) as Partial<Address>;
    if (
      !isBackendId(nodeId) ||
      typeof environmentId !== "string" ||
      !environmentId.trim() ||
      environmentId.length > 200 ||
      environmentId !== environmentId.trim()
    )
      throw new Error("Every deletion target needs a nodeId and environmentId.");
    const key = JSON.stringify([nodeId, environmentId]);
    if (seen.has(key)) throw new Error("An environment can only be listed once per machine.");
    seen.add(key);
    return { nodeId, environmentId };
  });
}

/** Resolve the same repository copy as the single tool. Repeat at approval:
 * a cached label or a new project at an old address never grants permission. */
async function directory(ctx: Context, projectId: string, targets: Address[]) {
  const self = await ctx.nodes.selfIdentity();
  const remote = Array.from(new Set(targets.map((t) => t.nodeId).filter((id) => id !== self)));
  const [project, profile, summaries] = await Promise.all([
    ctx.storage.getProject(projectId),
    ctx.invoke<{ displayName: string }>("get_backend_profile").catch(() => null),
    remote.length && !ctx.nodes.isLeaf() ? ctx.portal.summaries(remote).catch(() => null) : null,
  ]);
  const hint = repositoryHint(project?.gitUrl);
  return ({ nodeId, environmentId }: Address) => {
    const local = nodeId === self;
    const node = summaries?.nodes.find((n) => n.nodeId === nodeId);
    const copy = hint ? node?.projects.find((p) => p.repositoryHint === hint) : undefined;
    const ownerId = local ? projectId : copy?.ref.projectId;
    const cached = node?.environments.find(
      (e) => e.ref.environmentId === environmentId && e.projectId === ownerId && !e.isProjectHome,
    );
    const target = {
      nodeId,
      environmentId,
      nodeName: ((local ? profile?.displayName : node?.view.displayName) || nodeId).slice(0, 200),
      projectId: ownerId,
      projectName: (copy?.name || project?.name || projectId).slice(0, 1024),
      environmentName: cached?.name || environmentId,
    };
    const read = async <T>(command: string): Promise<T> => {
      if (local) return ctx.invoke<T>(command, { environmentId });
      if (!node?.available || ctx.nodes.isLeaf()) throw new Error("Machine unavailable.");
      const reply = await ctx.portal.invokeOnNode({ nodeId, command, args: { environmentId } });
      if (reply.outcome !== "ok") throw new Error("Machine unavailable.");
      return reply.result as T;
    };
    const worker = async () => {
      if (!project) throw new Error("The coordinator's project no longer exists.");
      if (!local && !node?.available) throw new Error("Machine unavailable.");
      if (!ownerId) throw new Error("No matching project on this machine.");
      const env = await read<Environment | null>("get_environment").catch(() => {
        throw new Error("Could not verify the environment on this machine.");
      });
      if (!env || env.id !== environmentId || env.projectId !== ownerId || env.projectHome === true)
        throw new Error("Not a worker in this project.");
      if (typeof env.name !== "string" || !env.name.trim() || env.name.length > 1024)
        throw new Error("Could not verify the environment name.");
      return env;
    };
    return { local, target, read, worker, cached };
  };
}

export async function prepareDeletions(
  ctx: Context,
  projectId: string,
  input: unknown[],
): Promise<NodeActionTarget[]> {
  if (ctx.nodes.isLeaf()) throw new Error("Deletion requests are unavailable in leaf mode.");
  const entries = addresses(input);
  const lookup = await directory(ctx, projectId, entries);
  return mapWithConcurrency(entries, 4, async (entry) => {
    const { target, worker, read, cached } = lookup(entry);
    try {
      const env = await worker();
      const changes = await read<{ paths: string[] }>("get_environment_uncommitted_paths").catch(
        () => null,
      );
      return {
        ...target,
        environmentName: env.name,
        deletion: {
          running: env.status === "running",
          openPr: env.prState === "open",
          uncommitted: Array.isArray(changes?.paths) ? changes.paths.length > 0 : null,
        },
      };
    } catch (error) {
      // No later reconnect can turn an unverified row into a deletion.
      return {
        ...target,
        deletion: {
          unavailable: error instanceof Error ? error.message : "Could not verify environment.",
          running: cached?.status === "running",
          openPr: cached?.prState === "open",
          uncommitted: null,
        },
      };
    }
  });
}

export async function executeDeletions(ctx: Context, request: NodeActionRequest) {
  const entries = addresses(request.targets);
  const lookup = await directory(ctx, request.requestedBy.projectId, entries);
  const jobs = entries.map((entry, index) => ({ entry, approved: request.targets[index]! }));
  const deletions = await mapWithConcurrency(
    jobs,
    4,
    async ({ entry, approved }): Promise<DeletionResult> => {
      const { target, local, worker } = lookup(entry);
      try {
        if (!approved.deletion || approved.deletion.unavailable)
          throw new Error(approved.deletion?.unavailable || "Missing deletion preview.");
        const env = await worker();
        if (target.projectId !== approved.projectId || env.name !== approved.environmentName)
          throw new Error("The project or environment changed since the request.");
        const args = { environmentId: entry.environmentId };
        if (local) await ctx.invoke("delete_environment", args);
        else {
          const reply = await ctx.portal.invokeOnNode({
            nodeId: entry.nodeId,
            command: "delete_environment",
            args,
            requestKey: `delete:${request.requestId}:${entry.environmentId}`,
          });
          if (reply.outcome === "unknown")
            throw new NodeOutcomeUnknownError("Lost deletion reply.");
        }
        return { ...entry, status: "deleted" };
      } catch (error) {
        if (error instanceof NodeOutcomeUnknownError)
          return {
            ...entry,
            status: "outcome-unknown",
            reason: "Lost the reply. Check before retrying.",
          };
        return {
          ...entry,
          status: "failed",
          reason: ((error instanceof Error && error.message) || "Deletion failed.")
            .replace(/\s+/g, " ")
            .slice(0, 160),
        };
      }
    },
  );
  const deleted = deletions.filter((d) => d.status === "deleted").length;
  const outcomeUnknown = deletions.some((d) => d.status === "outcome-unknown");
  return {
    code: outcomeUnknown
      ? "outcome-unknown"
      : deleted === entries.length
        ? "deleted"
        : "deletion-failed",
    message: outcomeUnknown
      ? `Confirmed ${deleted} of ${entries.length} deletions. Check machines with lost replies before retrying.`
      : `Deleted ${deleted} of ${entries.length} environments.`,
    outcomeUnknown,
    deletions,
  };
}

/** Keep every line even for 64 unusually long labels. Numbers refer to the
 * original tool input, so the compact form still identifies every target. */
export function deletionMail(request: NodeActionRequest, summary: string): string {
  const results = request.result?.deletions;
  if (!results) return summary;
  const render = (compact: boolean) =>
    summary +
    "\n" +
    results
      .map((entry, i) => {
        const target = request.targets[i]!;
        const label = compact
          ? ""
          : ` “${target.environmentName}” on ${target.nodeName} (${entry.nodeId}/${entry.environmentId})`;
        const reason = entry.reason
          ? ` — ${compact ? entry.reason.slice(0, 100) : entry.reason}`
          : "";
        return `#${i + 1}${label}: ${entry.status}${reason}`;
      })
      .join("\n");
  const full = render(false);
  return Buffer.byteLength(full) <= AGENT_MAIL_MAX_BODY_BYTES ? full : render(true);
}
