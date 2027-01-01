import { AGENT_MAIL_MAX_BODY_BYTES } from "@orkestrator/protocol/agent-mail";
import { MAX_ENVIRONMENT_DELETIONS } from "@orkestrator/protocol/coordinator";
import {
  failedDeletionMark,
  followDeletion,
  type DeletionFollowTiming,
  type DeletionWait,
} from "@orkestrator/protocol/environment-deletion-follow";
import { isBackendId } from "@orkestrator/protocol/federation";
import { repositoryHint } from "@orkestrator/protocol/node-summaries";
import { mapWithConcurrency } from "../environments/process-usage.js";
import { asRequestedDeletion } from "../coordinator/index.js";
import type { Environment } from "../models.js";
import type { StorageService } from "../storage/index.js";
import {
  savedDeletions,
  type DeletionResult,
  type NodeActionExecutor,
  type NodeActionExecutorHooks,
  type NodeActionRequest,
  type NodeActionTarget,
} from "./node-action-requests.js";
import { NodeOutcomeUnknownError } from "./node-link.js";
import type { NodePortal } from "./node-portal.js";
import type { NodeService } from "./node-service.js";

interface Context {
  storage: StorageService;
  nodes: NodeService;
  portal: NodePortal;
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  /** Fires when the backend stops: waiting ends and nothing more is sent. */
  stop?: AbortSignal;
  /** Tests shorten it; see `DELETION_FOLLOW_TIMING`. */
  deletionFollow?: Partial<DeletionFollowTiming>;
}

interface Address {
  nodeId: string;
  environmentId: string;
}

/** The machine answered that the environment is not there. */
class EnvironmentGoneError extends Error {
  constructor() {
    super("It no longer exists.");
  }
}

/** Line breaks and other controls: an ID never carries them, and mail rows must not. */
// oxlint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
// oxlint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

/** One line of mail data: controls become spaces, so a label cannot start a row. */
function oneLine(value: string): string {
  return value.replace(CONTROLS, " ");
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
      environmentId !== environmentId.trim() ||
      CONTROL.test(environmentId)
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
      if (!env) throw new EnvironmentGoneError();
      if (env.id !== environmentId || env.projectId !== ownerId || env.projectHome === true)
        throw new Error("Not a worker in this project.");
      if (typeof env.name !== "string" || !env.name.trim() || env.name.length > 1024)
        throw new Error("Could not verify the environment name.");
      return env;
    };
    /** The warnings the user would see now; an unreadable change count is null. */
    const risks = async (env: Environment) => {
      const changes = await read<{ paths: string[] }>("get_environment_uncommitted_paths").catch(
        () => null,
      );
      return {
        running: env.status === "running",
        openPr: env.prState === "open",
        uncommitted: Array.isArray(changes?.paths) ? changes.paths.length > 0 : null,
      };
    };
    return { local, target, worker, risks, cached };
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
    const { target, worker, risks, cached } = lookup(entry);
    try {
      const env = await worker();
      return { ...target, environmentName: env.name, deletion: await risks(env) };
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

/**
 * A warning the user did not see: the review showed the target without it.
 * A change count that cannot be read now counts as new when the review
 * promised none, since the user approved a clean worktree.
 */
function newRisk(
  shown: NonNullable<NodeActionTarget["deletion"]>,
  now: { running: boolean; openPr: boolean; uncommitted: boolean | null },
): string | null {
  if (now.uncommitted === true && shown.uncommitted !== true)
    return "It has uncommitted changes the review did not show.";
  if (now.uncommitted === null && shown.uncommitted === false)
    return "Could not recheck its uncommitted changes.";
  if (now.openPr && !shown.openPr) return "It has an open pull request the review did not show.";
  if (now.running && !shown.running) return "It started running after the review.";
  return null;
}

/**
 * A single request's target with its machine, project and warnings, read by
 * the owner as for a batch. When the environment cannot be read, the target
 * keeps its names and carries no warnings, and the review shows them as unknown.
 */
export async function previewDeletion(
  ctx: Context,
  projectId: string,
  target: NodeActionTarget,
): Promise<NodeActionTarget> {
  if (!target.environmentId) return target;
  const entry = { nodeId: target.nodeId, environmentId: target.environmentId };
  const found = await directory(ctx, projectId, [entry])
    .then((lookup) => lookup(entry))
    .catch(() => null);
  if (!found) return target;
  const { nodeName, projectName, projectId: ownerId } = found.target;
  // `directory` names an unknown project by its ID, which tells the user nothing.
  const named = projectName === projectId ? target : { ...target, projectName };
  try {
    const env = await found.worker();
    return {
      ...named,
      nodeName,
      projectId: ownerId,
      environmentName: env.name,
      deletion: await found.risks(env),
    };
  } catch {
    return named;
  }
}

/**
 * Check a single request's target again before its deletion, as a batch does.
 * Throws on a project, name or warning the review did not show, and answers
 * whether the environment has already gone, or the failed deletion it still
 * carries. A target without a preview (an older record, or one that could not
 * be read) has nothing to compare with.
 */
export async function recheckDeletion(
  ctx: Context,
  projectId: string,
  target: NodeActionTarget,
): Promise<{ earlier?: string } | "gone"> {
  if (!target.deletion || !target.environmentId) return {};
  const entry = { nodeId: target.nodeId, environmentId: target.environmentId };
  const { target: current, worker, risks } = (await directory(ctx, projectId, [entry]))(entry);
  let env: Environment;
  try {
    env = await worker();
  } catch (error) {
    if (error instanceof EnvironmentGoneError) return "gone";
    throw error;
  }
  if (current.projectId !== target.projectId || env.name !== target.environmentName)
    throw new Error(
      "The project or environment changed since the request. Ask again to delete it.",
    );
  const changed = newRisk(target.deletion, await risks(env));
  if (changed) throw new Error(`${changed} Ask again to delete it.`);
  return { earlier: failedDeletionMark(env) };
}

/** The environment as its machine has it now, or null once it is gone. */
async function readEnvironment(
  ctx: Context,
  { nodeId, environmentId }: Address,
  local: boolean,
): Promise<unknown> {
  const command = "get_environment";
  const args = { environmentId };
  if (local) return ctx.invoke<unknown>(command, args);
  const reply = await ctx.portal.invokeOnNode({ nodeId, command, args });
  if (reply.outcome !== "ok") throw new NodeOutcomeUnknownError("No answer.");
  return reply.result;
}

/** The backend stopped while a deletion was awaited. The next start goes on. */
class DeletionStoppedError extends Error {}

/**
 * Delete one approved environment, or (`sent`) only learn what became of a
 * deletion an earlier run sent. When no answer came, its machine is asked by
 * reading until the deletion has ended, and the deletion is never sent again.
 * Returns once it is gone. Throws the machine's reason when it failed, and a
 * `NodeOutcomeUnknownError` when nothing could be learned in time.
 */
async function deleteAndFollow(
  ctx: Context,
  request: NodeActionRequest,
  entry: Address,
  options: {
    local: boolean;
    /** What the record says of a write that was in flight. */
    sent?: DeletionResult;
    earlier?: string;
    save: (waiting: DeletionWait) => Promise<void>;
  },
): Promise<void> {
  const { local, sent, save } = options;
  const { nodeId, environmentId } = entry;
  const args = { environmentId };
  const requestKey = `delete:${request.requestId}:${environmentId}`.slice(0, 128);
  const command = "delete_environment";

  const send = async (): Promise<"deleted" | "no-answer"> => {
    try {
      if (local) {
        await ctx.invoke(command, args);
        return "deleted";
      }
      const reply = await ctx.portal.invokeOnNode({ nodeId, command, args, requestKey });
      return reply.outcome === "ok" ? "deleted" : "no-answer";
    } catch (error) {
      // What a closing link or backend answers says nothing about the deletion.
      if (ctx.stop?.aborted) throw new DeletionStoppedError();
      if (error instanceof NodeOutcomeUnknownError) return "no-answer";
      throw error;
    }
  };
  const follow = async () => {
    // This request tells the user from here on, so the machine's own notice
    // of a lost answer goes. It returns when nothing can be learned.
    const ledger = local ? undefined : ctx.portal.outcomes;
    for (const record of ledger?.list(nodeId) ?? [])
      if (record.command === command && record.requestKey === requestKey)
        await ledger?.dismiss(record.outcomeId);
    const end = await followDeletion({
      environmentId,
      read: () => readEnvironment(ctx, entry, local),
      earlier: options.earlier,
      known: sent?.waiting,
      onWait: save,
      signal: ctx.stop,
      timing: ctx.deletionFollow,
    });
    if (end.outcome === "deleted") return;
    if (end.outcome === "stopped") throw new DeletionStoppedError();
    if (end.outcome === "failed") throw new Error(end.reason);
    if (isBackendId(nodeId)) await ledger?.record({ nodeId, command, requestKey });
    throw new NodeOutcomeUnknownError(end.reason);
  };
  await asRequestedDeletion(
    ctx.storage,
    request.requestedBy,
    { environmentId, ...(local ? {} : { nodeId }) },
    async () => {
      if (sent || (await send()) === "no-answer") await follow();
    },
    (error) => error instanceof NodeOutcomeUnknownError || error instanceof DeletionStoppedError,
  );
}

/** Saves a request's rows one at a time, in order; each save holds every row so far. */
function deletionProgress(rows: DeletionResult[], hooks?: NodeActionExecutorHooks) {
  let saving = Promise.resolve();
  const save = () => {
    if (!hooks) return Promise.resolve();
    const snapshot = rows.map((row) => ({ ...row }));
    saving = saving.catch(() => undefined).then(() => hooks.progress(snapshot));
    return saving;
  };
  return {
    rows,
    save,
    record: (index: number, row: DeletionResult) => {
      rows[index] = row;
      return save();
    },
  };
}

/** The row of a write that was sent. Saved before it is: a restart then asks what became of it. */
function inFlight(entry: Address, waiting: DeletionWait, earlier?: string): DeletionResult {
  return {
    ...entry,
    status: "outcome-unknown",
    reason: "Interrupted during deletion. Check before retrying.",
    waiting,
    ...(earlier === undefined ? {} : { earlier }),
  };
}

/**
 * Delete every verified target. Progress is saved before and after each
 * write, so a restart can report what happened without replaying a write.
 * Machines do not wait for each other: each deletes up to four at once, and
 * one whose answer was lost keeps its place until its end is known.
 */
export async function executeDeletions(
  ctx: Context,
  request: NodeActionRequest,
  hooks?: NodeActionExecutorHooks,
): Promise<Awaited<ReturnType<NodeActionExecutor>>> {
  const entries = addresses(request.targets);
  const interrupted = hooks?.interrupted === true;
  const self = await ctx.nodes.selfIdentity();
  const lookup = interrupted ? null : await directory(ctx, request.requestedBy.projectId, entries);
  const progress = deletionProgress(
    interrupted
      ? savedDeletions(request)
      : entries.map((entry) => ({ ...entry, status: "not-attempted" })),
    hooks,
  );
  await progress.save();

  const run = async (index: number) => {
    const entry = entries[index]!;
    const approved = request.targets[index]!;
    const sent = interrupted ? progress.rows[index] : undefined;
    if (sent && sent.status !== "outcome-unknown") return;
    if (ctx.stop?.aborted) throw new DeletionStoppedError();
    const settle = (result: DeletionResult) =>
      progress.record(index, result).catch(() => undefined);
    try {
      let earlier = sent?.earlier;
      if (lookup) {
        const { target, worker, risks } = lookup(entry);
        if (!approved.deletion || approved.deletion.unavailable)
          throw new Error(approved.deletion?.unavailable || "Missing deletion preview.");
        const env = await worker();
        if (target.projectId !== approved.projectId || env.name !== approved.environmentName)
          throw new Error("The project or environment changed since the request.");
        const changed = newRisk(approved.deletion, await risks(env));
        if (changed) throw new Error(`${changed} Ask again to delete it.`);
        earlier = failedDeletionMark(env);
        await progress.record(index, inFlight(entry, {}, earlier));
      }
      await deleteAndFollow(ctx, request, entry, {
        local: entry.nodeId === self,
        sent,
        earlier,
        save: (waiting) => progress.record(index, inFlight(entry, waiting, earlier)),
      });
      await settle({ ...entry, status: "deleted" });
    } catch (error) {
      if (error instanceof DeletionStoppedError) throw error;
      await settle({
        ...entry,
        status: error instanceof NodeOutcomeUnknownError ? "outcome-unknown" : "failed",
        reason: oneLine((error instanceof Error && error.message) || "Deletion failed.")
          .replace(/\s+/g, " ")
          .slice(0, 160),
      });
    }
  };
  const machines = Array.from(new Set(entries.map((entry) => entry.nodeId)));
  const runs = await Promise.allSettled(
    machines.map((nodeId) =>
      mapWithConcurrency(
        entries.flatMap((entry, index) => (entry.nodeId === nodeId ? [index] : [])),
        4,
        run,
      ),
    ),
  );
  for (const outcome of runs) {
    if (outcome.status === "fulfilled") continue;
    if (outcome.reason instanceof DeletionStoppedError) return STOPPED;
    throw outcome.reason;
  }
  const deletions = progress.rows;
  const deleted = deletions.filter((d) => d.status === "deleted").length;
  const outcomeUnknown = deletions.some((d) => d.status === "outcome-unknown");
  return {
    code: outcomeUnknown
      ? "outcome-unknown"
      : deleted === entries.length
        ? "deleted"
        : "deletion-failed",
    message: outcomeUnknown
      ? `Confirmed ${deleted} of ${entries.length} deletions. Check the machines with unknown outcomes before retrying.`
      : `Deleted ${deleted} of ${entries.length} environments.`,
    outcomeUnknown,
    deletions,
  };
}

const STOPPED = { code: "stopped", message: "The backend is stopping.", stopped: true };

/** Delete the target of a single request, which keeps the route check it was approved with. */
export async function executeDeletion(
  ctx: Context,
  request: NodeActionRequest,
  hooks?: NodeActionExecutorHooks,
): Promise<Awaited<ReturnType<NodeActionExecutor>>> {
  const self = await ctx.nodes.selfIdentity();
  const interrupted = hooks?.interrupted === true;
  const label = (target: NodeActionTarget) =>
    `“${target.environmentName ?? target.environmentId}” on ${target.nodeName}`;
  const entries = request.targets.map(({ nodeId, environmentId }) => {
    if (!environmentId) throw new Error("A deletion target names its environment.");
    return { nodeId, environmentId };
  });
  const before = interrupted ? savedDeletions(request) : [];
  // An older version saved no progress, so what it may have sent is asked for.
  const unsaved = interrupted && !request.result?.deletions;
  const progress = deletionProgress(
    entries.map((entry, index) =>
      unsaved ? inFlight(entry, {}) : (before[index] ?? { ...entry, status: "not-attempted" }),
    ),
    hooks,
  );
  const done: string[] = [];
  const gone: string[] = [];
  const soFar = () => (done.length ? `Already deleted ${done.join(", ")}. ` : "");
  for (const [index, entry] of entries.entries()) {
    const target = request.targets[index]!;
    const sent = interrupted ? progress.rows[index] : undefined;
    if (sent?.status === "deleted") {
      done.push(label(target));
      continue;
    }
    if (sent && sent.status !== "outcome-unknown")
      throw new Error(`${soFar()}${label(target)}: ${sent.reason ?? "Nothing was deleted."}`);
    let earlier = sent?.earlier;
    if (!sent) {
      const found = await recheckDeletion(ctx, request.requestedBy.projectId, target);
      if (found === "gone") {
        gone.push(label(target));
        continue;
      }
      earlier = target.deletion
        ? found.earlier
        : await readEnvironment(ctx, entry, entry.nodeId === self)
            .then(failedDeletionMark)
            .catch(() => undefined);
      await progress.record(index, inFlight(entry, {}, earlier));
    }
    try {
      await deleteAndFollow(ctx, request, entry, {
        local: entry.nodeId === self,
        sent,
        earlier,
        save: (waiting) => progress.record(index, inFlight(entry, waiting, earlier)),
      });
    } catch (error) {
      if (error instanceof DeletionStoppedError) return STOPPED;
      if (!(error instanceof NodeOutcomeUnknownError)) throw error;
      return {
        code: "outcome-unknown",
        message: `${soFar()}${label(target)}: ${error.message}`,
        outcomeUnknown: true,
      };
    }
    done.push(label(target));
    await progress.record(index, { ...entry, status: "deleted" }).catch(() => undefined);
  }
  // Another approved request can name the same environment.
  if (!done.length)
    return {
      code: "already-gone",
      message: `${gone.join(", ")} had already been deleted.`,
      stale: true,
    };
  return {
    code: "deleted",
    message: `Deleted ${done.join(", ")}.${gone.length ? ` ${gone.join(", ")} had already been deleted.` : ""}`,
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
          : oneLine(
              ` “${target.environmentName}” on ${target.nodeName} (${entry.nodeId}/${entry.environmentId})`,
            );
        const why = entry.reason ? oneLine(entry.reason) : "";
        const reason = why ? ` — ${compact ? why.slice(0, 100) : why}` : "";
        return `#${i + 1}${label}: ${entry.status}${reason}`;
      })
      .join("\n");
  const full = render(false);
  return Buffer.byteLength(full) <= AGENT_MAIL_MAX_BODY_BYTES ? full : render(true);
}
