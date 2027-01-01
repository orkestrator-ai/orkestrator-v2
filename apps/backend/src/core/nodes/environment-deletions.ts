import { AGENT_MAIL_MAX_BODY_BYTES } from "@orkestrator/protocol/agent-mail";
import { MAX_ENVIRONMENT_DELETIONS } from "@orkestrator/protocol/coordinator";
import {
  DELETION_FOLLOW_TIMING,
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
import type { DeletionTurns } from "./deletion-turns.js";
import {
  isDeletionInFlight,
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
}

interface ExecutionContext extends Context {
  turns: DeletionTurns;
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

/** What was read just before a deletion: that it is gone, or the failed deletion it carries. */
type Prepared = { earlier?: string | null } | "gone";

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
): Promise<Prepared> {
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
  ctx: ExecutionContext,
  request: NodeActionRequest,
  entry: Address,
  options: {
    local: boolean;
    /** What the record says of a write that was in flight. */
    sent?: DeletionResult;
    earlier?: string | null;
    /** When to stop asking, whichever run asks. */
    followUntil: number;
    save: (waiting: DeletionWait) => Promise<void>;
  },
): Promise<void> {
  const { local, sent, save, earlier } = options;
  const { nodeId, environmentId } = entry;
  const args = { environmentId };
  const requestKey = `delete:${request.requestId}:${environmentId}`.slice(0, 128);
  const command = "delete_environment";
  const read = () => readEnvironment(ctx, entry, local);

  /** This node answers only at the end, so its record is read beside the command for the step. */
  const deleteHere = async () => {
    const ended = new AbortController();
    void followDeletion({
      environmentId,
      read,
      earlier,
      onWait: async (wait) => {
        if (wait.deleting && !wait.unreachable && !ended.signal.aborted) await save(wait);
      },
      signal: ctx.stop ? AbortSignal.any([ended.signal, ctx.stop]) : ended.signal,
      timing: { ...ctx.deletionFollow, limitMs: Infinity, notStartedMs: Infinity },
    });
    try {
      await ctx.invoke(command, args);
    } finally {
      ended.abort();
    }
  };
  const send = async (): Promise<"deleted" | "no-answer"> => {
    // The checks and the save before this took time: a stopped node sends nothing.
    if (ctx.stop?.aborted) throw new DeletionStoppedError();
    try {
      if (local) {
        await deleteHere();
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
    const { resumeMs } = { ...DELETION_FOLLOW_TIMING, ...ctx.deletionFollow };
    const end = await followDeletion({
      environmentId,
      read,
      earlier,
      known: sent?.waiting,
      endsAt: sent ? Math.max(options.followUntil, Date.now() + resumeMs) : options.followUntil,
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

/**
 * Saves a request's rows one at a time, in order; each save holds every row so
 * far. Once the node stops, nothing more is saved: the next start may already
 * have read the record.
 */
function deletionProgress(
  rows: DeletionResult[],
  hooks: NodeActionExecutorHooks | undefined,
  stop: AbortSignal | undefined,
) {
  let saving = Promise.resolve();
  const save = () => {
    if (!hooks) return Promise.resolve();
    const snapshot = rows.map((row) => ({ ...row }));
    saving = saving
      .catch(() => undefined)
      .then(() => {
        if (stop?.aborted) throw new DeletionStoppedError();
        return hooks.progress(snapshot);
      });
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
function inFlight(
  entry: Address,
  waiting: DeletionWait,
  { earlier, followUntil }: Pick<DeletionResult, "earlier" | "followUntil">,
): DeletionResult {
  return {
    ...entry,
    status: "outcome-unknown",
    reason: "Interrupted during deletion. Check before retrying.",
    waiting,
    ...(earlier === undefined ? {} : { earlier }),
    ...(followUntil === undefined ? {} : { followUntil }),
  };
}

/** `reason` of a single request's row whose environment had gone before its deletion was sent. */
const ALREADY_GONE = "It had already been deleted.";

/**
 * Delete every target that `prepare` lets through. Progress is saved before
 * and after each write, so a restart can report what happened without
 * replaying a write. Machines do not wait for each other: each deletes a few
 * at once (`DeletionTurns`), and one whose answer was lost keeps its turn
 * until its end is known or its machine is out of reach. Returns a row for
 * each target and, where one failed, what was thrown.
 */
async function runDeletions(
  ctx: ExecutionContext,
  request: NodeActionRequest,
  entries: Address[],
  hooks: NodeActionExecutorHooks | undefined,
  options: {
    prepare: (index: number) => Promise<Prepared>;
    maxReason: number;
  },
): Promise<{ rows: DeletionResult[]; errors: unknown[] }> {
  const interrupted = hooks?.interrupted === true;
  // An older version saved no progress, so what it may have sent is asked for.
  const unsaved = interrupted && !request.result?.deletions;
  const self = await ctx.nodes.selfIdentity();
  const { limitMs } = { ...DELETION_FOLLOW_TIMING, ...ctx.deletionFollow };
  const progress = deletionProgress(
    unsaved
      ? entries.map((entry) => inFlight(entry, {}, {}))
      : interrupted
        ? savedDeletions(request)
        : entries.map((entry) => ({ ...entry, status: "not-attempted" })),
    hooks,
    ctx.stop,
  );
  if (!interrupted) await progress.save();

  const errors: unknown[] = [];
  const runs: Promise<void>[] = [];
  const run = async (index: number) => {
    const entry = entries[index]!;
    const sent = interrupted ? progress.rows[index] : undefined;
    if (sent && !isDeletionInFlight(sent)) return;
    // Named twice, it is deleted once: the second finds it gone.
    const first = entries.findIndex(
      ({ nodeId, environmentId }) =>
        nodeId === entry.nodeId && environmentId === entry.environmentId,
    );
    if (first < index) await runs[first]?.catch(() => undefined);
    // What an earlier run sent is only asked about, which needs no turn.
    const release = sent ? () => {} : await ctx.turns.take(entry.nodeId, ctx.stop);
    if (!release || ctx.stop?.aborted) throw new DeletionStoppedError();
    const settle = (result: DeletionResult) =>
      progress.record(index, result).catch(() => undefined);
    try {
      let earlier = sent?.earlier;
      if (!sent) {
        const found = await options.prepare(index);
        if (found === "gone") {
          await settle({ ...entry, status: "deleted", reason: ALREADY_GONE });
          return;
        }
        earlier = found.earlier;
      }
      const followUntil = sent?.followUntil ?? Date.now() + limitMs;
      const save = (waiting: DeletionWait) =>
        progress.record(index, inFlight(entry, waiting, { earlier, followUntil }));
      if (!sent) await save({ sent: true });
      // A row from an older version: its limit counts from now, also after another restart.
      else if (sent.followUntil === undefined)
        await save(sent.waiting ?? {}).catch(() => undefined);
      await deleteAndFollow(ctx, request, entry, {
        local: entry.nodeId === self,
        sent,
        earlier,
        followUntil,
        save: (waiting) => {
          if (waiting.unreachable) release();
          return save(waiting);
        },
      });
      await settle({ ...entry, status: "deleted" });
    } catch (error) {
      if (ctx.stop?.aborted || error instanceof DeletionStoppedError)
        throw new DeletionStoppedError();
      errors[index] = error;
      const unknown = error instanceof NodeOutcomeUnknownError;
      await settle({
        ...entry,
        status: unknown ? "outcome-unknown" : "failed",
        ...(unknown ? { ended: true } : {}),
        reason: oneLine((error instanceof Error && error.message) || "Deletion failed.")
          .replace(/\s+/g, " ")
          .slice(0, options.maxReason),
      });
    } finally {
      release();
    }
  };
  for (const index of entries.keys()) runs.push(run(index));
  for (const outcome of await Promise.allSettled(runs))
    if (outcome.status === "rejected") throw outcome.reason;
  return { rows: progress.rows, errors };
}

type Outcome = Awaited<ReturnType<NodeActionExecutor>>;

/** What a stopping node learns last is no outcome: the request stays as saved for the next start. */
async function unlessStopped(ctx: ExecutionContext, run: () => Promise<Outcome>): Promise<Outcome> {
  const stopped = { code: "stopped", message: "The backend is stopping.", stopped: true };
  try {
    const outcome = await run();
    return ctx.stop?.aborted ? stopped : outcome;
  } catch (error) {
    if (ctx.stop?.aborted || error instanceof DeletionStoppedError) return stopped;
    throw error;
  }
}

/** Delete every verified target of a batch; each has its own outcome. */
export function executeDeletions(
  ctx: ExecutionContext,
  request: NodeActionRequest,
  hooks?: NodeActionExecutorHooks,
): Promise<Outcome> {
  return unlessStopped(ctx, async () => {
    const entries = addresses(request.targets);
    const lookup = hooks?.interrupted
      ? null
      : await directory(ctx, request.requestedBy.projectId, entries);
    const { rows: deletions } = await runDeletions(ctx, request, entries, hooks, {
      maxReason: 160,
      prepare: async (index) => {
        if (!lookup) throw new Error("An interrupted deletion is only asked about.");
        const approved = request.targets[index]!;
        const { target, worker, risks } = lookup(entries[index]!);
        if (!approved.deletion || approved.deletion.unavailable)
          throw new Error(approved.deletion?.unavailable || "Missing deletion preview.");
        const env = await worker();
        if (target.projectId !== approved.projectId || env.name !== approved.environmentName)
          throw new Error("The project or environment changed since the request.");
        const changed = newRisk(approved.deletion, await risks(env));
        if (changed) throw new Error(`${changed} Ask again to delete it.`);
        return { earlier: failedDeletionMark(env) };
      },
    });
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
  });
}

/**
 * Delete what a single request names, which keeps the route check it was
 * approved with. It can name several environments: each then has its own
 * outcome, as in a batch.
 */
export function executeDeletion(
  ctx: ExecutionContext,
  request: NodeActionRequest,
  hooks?: NodeActionExecutorHooks,
): Promise<Outcome> {
  return unlessStopped(ctx, async () => {
    const entries = request.targets.map(({ nodeId, environmentId }) => {
      if (!environmentId) throw new Error("A deletion target names its environment.");
      return { nodeId, environmentId };
    });
    const self = await ctx.nodes.selfIdentity();
    const { rows, errors } = await runDeletions(ctx, request, entries, hooks, {
      maxReason: 600,
      prepare: async (index) => {
        const target = request.targets[index]!;
        const entry = entries[index]!;
        const found = await recheckDeletion(ctx, request.requestedBy.projectId, target);
        if (found === "gone" || target.deletion) return found;
        return {
          earlier: await readEnvironment(ctx, entry, entry.nodeId === self)
            .then(failedDeletionMark)
            .catch(() => undefined),
        };
      },
    });
    const label = (index: number) => {
      const target = request.targets[index]!;
      return `“${target.environmentName ?? target.environmentId}” on ${target.nodeName}`;
    };
    const labels = (accept: (row: DeletionResult) => boolean) =>
      rows.flatMap((row, index) => (accept(row) ? [label(index)] : [])).join(", ");
    const isGone = (row: DeletionResult) => row.status === "deleted" && row.reason === ALREADY_GONE;
    const done = labels((row) => row.status === "deleted" && !isGone(row));
    const gone = labels(isGone);
    const outcomeUnknown = rows.some((row) => row.status === "outcome-unknown");
    if (rows.some((row) => row.status !== "deleted")) {
      // The one reason is the whole outcome.
      if (rows.length === 1 && !outcomeUnknown && errors[0]) throw errors[0];
      const open = rows.flatMap((row, index) =>
        row.status === "deleted"
          ? []
          : [`${label(index)}: ${row.reason ?? "Nothing was deleted."}`],
      );
      return {
        code: outcomeUnknown ? "outcome-unknown" : "deletion-failed",
        message: `${done ? `Already deleted ${done}. ` : ""}${open.join(" ")}`.slice(0, 2_000),
        outcomeUnknown,
        deletions: rows,
      };
    }
    // Another approved request can name the same environment.
    if (!done)
      return {
        code: "already-gone",
        message: `${gone} had already been deleted.`,
        stale: true,
      };
    return {
      code: "deleted",
      message: `Deleted ${done}.${gone ? ` ${gone} had already been deleted.` : ""}`,
      ...(rows.length > 1 ? { deletions: rows } : {}),
    };
  });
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
