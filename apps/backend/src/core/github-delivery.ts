import type { GitHubDeliverySnapshot } from "@orkestrator/protocol/contract/domains/docker";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { type CommandContext, getDockerStatus } from "./commands/index.js";
import { resolveContainerGitHubToken } from "./git/index.js";
import { operationStatus } from "./public-api/operation-ledger.js";
import type { GitHubDelivery, GitHubIntent, GitHubTarget } from "./storage/index.js";
import { resolveContainerOwnership } from "./containers/lifecycle-service.js";
import { syncRuntimeGitHubCredential } from "./containers/github-credential.js";

const log = createLogger("docker");

const delays = [2000, 10000];
const pageSize = 25;
// A start that keeps losing to newer saves hands the container to the worker.
const maxSupersessions = 3;

function eligible(target: GitHubTarget) {
  return (
    target.state === "applying" || (target.state !== "updated" && target.attempts <= delays.length)
  );
}

function due(target: GitHubTarget, now: number) {
  return eligible(target) && target.retryAt <= now;
}

type Assignment = Pick<GitHubTarget, "environmentId" | "containerId">;

const keyOf = (target: Assignment) => `${target.environmentId}\0${target.containerId}`;

function fresh({ environmentId, containerId }: Assignment): GitHubTarget {
  return { environmentId, containerId, state: "pending", attempts: 0, retryAt: 0 };
}

async function assignments(storage: CommandContext["storage"]): Promise<Assignment[]> {
  return (await storage.loadEnvironments()).flatMap((env) =>
    env.containerId ? [{ environmentId: env.id, containerId: env.containerId }] : [],
  );
}

/** The assigned containers differ from the stored environment targets. */
function membershipChanged(row: GitHubDelivery, assigned: readonly Assignment[]) {
  const stored = row.targets.filter((t) => t.environmentId !== "").map(keyOf);
  const live = new Set(assigned.map(keyOf));
  return stored.length !== live.size || stored.some((key) => !live.has(key));
}

/**
 * The targets of `intent`: every assigned container, plus each unassigned
 * container that was ever given a credential. Those stay tracked across
 * operations until Docker confirms them gone or an environment adopts them,
 * so a later clear reaches them too.
 */
function planTargets(
  intent: GitHubIntent,
  previous: GitHubDelivery | null,
  assigned: readonly Assignment[],
  unassignedStart?: string,
): GitHubDelivery {
  const existing = previous?.operationId === intent.operationId ? previous : null;
  const prior = new Map(existing?.targets.map((t) => [keyOf(t), t]));
  const adopted = new Set(assigned.map((a) => a.containerId));
  const targets = assigned.map((a) => prior.get(keyOf(a)) ?? fresh(a));
  const recipients = new Map<string, GitHubTarget>();
  for (const target of previous?.targets ?? []) {
    if (target.environmentId !== "" || adopted.has(target.containerId)) continue;
    recipients.set(target.containerId, existing ? target : fresh(target));
  }
  if (unassignedStart && !adopted.has(unassignedStart) && !recipients.has(unassignedStart)) {
    recipients.set(unassignedStart, fresh({ environmentId: "", containerId: unassignedStart }));
  }
  targets.push(...recipients.values());
  return { ...intent, revision: existing?.revision ?? 0, targets };
}

function rowChanged(existing: GitHubDelivery | null, row: GitHubDelivery) {
  return (
    !existing ||
    existing.operationId !== row.operationId ||
    existing.targets.length !== row.targets.length ||
    row.targets.some((t) => !existing.targets.includes(t))
  );
}

/** Messages this module raises itself; they carry no Docker output. */
class DeliveryError extends Error {}

/**
 * A start failure's cause without command output, which can name an older
 * token the redaction does not know about.
 */
function safeCause(error: unknown) {
  if (error instanceof DeliveryError) return error.message;
  const exitCode = (error as { exitCode?: unknown } | null)?.exitCode;
  return typeof exitCode === "number" ? `exit code ${exitCode}` : "unexpected error";
}

async function containerState(containerId: string) {
  try {
    return (await getDockerStatus(containerId)) === "running" ? "running" : "stopped";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such (object|container)/i.test(message)) return "missing";
    throw error;
  }
}

export async function githubDeliverySnapshot(
  { storage }: CommandContext,
  offset: number,
): Promise<GitHubDeliverySnapshot> {
  const { instanceId: installationId } = await storage.previewServices.getPreviewBackendIdentity();
  const row = await storage.githubDelivery.read();
  const intent = await storage.githubIntent();
  if (!intent) return { installationId, operation: null };
  const current = row?.operationId === intent.operationId ? row : null;
  const targets = current?.targets ?? [];
  const updated = targets.filter((t) => t.state === "updated").length;
  const busy = !current || targets.some(eligible);
  const complete = current && updated === targets.length;
  const start = Number.isSafeInteger(offset) && offset >= 0 && offset < targets.length ? offset : 0;
  return {
    installationId,
    operation: {
      ...operationStatus({
        operationId: intent.operationId,
        revision: current?.revision ?? 0,
        stage: !current ? "scheduled" : complete ? "complete" : busy ? "delivering" : "waiting",
        state: !current
          ? "admitted"
          : complete
            ? "succeeded"
            : busy
              ? "running"
              : updated
                ? "partial"
                : "failed",
      }),
      actions: busy ? ["refresh"] : complete ? [] : ["retry"],
      total: targets.length,
      updated,
      // An unassigned container has no environment; its empty id is the
      // only identifier clients see, never the Docker id.
      results: targets
        .slice(start, start + pageSize)
        .map(({ environmentId, state }) => ({ environmentId, state })),
    },
  };
}

// A retry is a compare-and-set on the exact observed outcome. Replaying
// a lost reply cannot reset the attempt budget a second time.
export async function retryGithubDelivery(
  context: CommandContext,
  expected: {
    installationId: string;
    operationId: string;
    revision: number;
  },
) {
  const { storage } = context;
  const { instanceId } = await storage.previewServices.getPreviewBackendIdentity();
  if (instanceId !== expected.installationId) return false;
  return storage.githubDelivery.serialize(async (save) => {
    const row = await storage.githubDelivery.read();
    if (
      !row ||
      row.operationId !== expected.operationId ||
      row.revision !== expected.revision ||
      (await storage.githubIntent())?.operationId !== row.operationId ||
      row.targets.some(eligible) ||
      row.targets.every((t) => t.state === "updated")
    )
      return false;
    for (const target of row.targets) {
      if (target.state !== "updated")
        Object.assign(target, { state: "pending", attempts: 0, retryAt: 0 });
    }
    await save(row);
    storage.wakeGitHubDelivery();
    return true;
  });
}

type Start = { environmentId?: string; containerId: string };
type Mode = "background" | "legacy" | Start;
type Result = { updated: string[]; failed: [string, string][] };

/**
 * Applies the stored credential intent to containers. The storage lease is
 * held per container, never across the whole fleet, and every hold re-reads
 * the intent and the target. The in-container fence orders a docker exec
 * that outlives its caller.
 *
 * A start (`mode` names the container) fails only when the write itself
 * failed. A signed-out host login clears the old access, lets the start
 * continue and stays retryable; a newer save during the start is re-planned
 * a bounded number of times and then left to the worker.
 */
export async function reconcileGithubDelivery(
  context: CommandContext,
  mode: Mode = "background",
  stopped = () => false,
  started: ReadonlySet<string> = new Set(),
): Promise<Result> {
  const { storage } = context;
  const result: Result = { updated: [], failed: [] };
  // A config written before delivery existed has no revision to fence on.
  if (mode !== "background") await storage.ensureGitHubIntent();
  for (let pass = 0; pass < maxSupersessions; pass++) {
    const outcome = await reconcilePass(context, mode, stopped, started, result);
    // The worker is woken by the newer save and plans it itself.
    if (outcome === "done" || mode === "background") return result;
  }
  storage.wakeGitHubDelivery();
  return result;
}

async function reconcilePass(
  context: CommandContext,
  mode: Mode,
  stopped: () => boolean,
  started: ReadonlySet<string>,
  result: Result,
): Promise<"done" | "superseded"> {
  const { storage } = context;
  const start = typeof mode === "object" ? mode : null;
  const intent = (await storage.githubIntent()) ?? null;
  if (!intent && mode === "background") return "done";
  const assigned = await assignments(storage);
  // Without a stored intent (a store that cannot hold one) the plan is
  // transient and the write unfenced, as before delivery existed.
  const planned = await storage.githubDelivery.serialize(async (save) => {
    const previous = intent ? await storage.githubDelivery.read() : null;
    const row = planTargets(
      intent ?? { operationId: "", sequence: 0 },
      previous,
      assigned,
      start && !start.environmentId ? start.containerId : undefined,
    );
    if (intent && rowChanged(previous?.operationId === intent.operationId ? previous : null, row))
      await save(row);
    return row;
  });
  const transient = intent ? null : planned;
  if (
    start?.environmentId &&
    !planned.targets.some(
      (t) => t.environmentId === start.environmentId && t.containerId === start.containerId,
    )
  ) {
    throw new Error("Container assignment changed during startup");
  }
  const wanted = (target: GitHubTarget) => {
    if (start)
      return (
        target.containerId === start.containerId &&
        target.environmentId === (start.environmentId ?? "")
      );
    if (mode === "legacy") return true;
    if (target.state === "updated") return false;
    return due(target, Date.now()) || started.has(target.containerId);
  };
  for (const target of planned.targets.filter(wanted)) {
    if (stopped()) return "done";
    const outcome = await applyTarget(context, mode, intent, target, wanted, result, transient);
    if (outcome === "superseded") return "superseded";
  }
  return "done";
}

async function applyTarget(
  context: CommandContext,
  mode: Mode,
  intent: GitHubIntent | null,
  planned: GitHubTarget,
  wanted: (target: GitHubTarget) => boolean,
  result: Result,
  transient: GitHubDelivery | null,
): Promise<"done" | "superseded"> {
  const { storage, runtime } = context;
  const start = typeof mode === "object" ? mode : null;
  const superseded = async () =>
    ((await storage.githubIntent()) ?? null)?.operationId !== intent?.operationId;
  return storage.githubDelivery.serialize(async (save) => {
    if (await superseded()) return "superseded";
    const row = transient ?? (await storage.githubDelivery.read());
    if (!row || row.operationId !== (intent?.operationId ?? "")) return "superseded";
    const target = row.targets.find((t) => keyOf(t) === keyOf(planned));
    // Another backend finished it, or the assignment changed since planning.
    if (!target || !wanted(target)) {
      if (start?.environmentId && !target)
        throw new Error("Container assignment changed during startup");
      return "done";
    }
    const { containerId, environmentId } = target;
    const persist = async () => {
      if (!transient) await save(row);
    };
    const interrupted = target.state === "applying";
    const before = target.state;
    target.state = "applying";
    await persist();
    let failure: unknown;
    try {
      const state = start ? "running" : await containerState(containerId);
      if (state === "missing" && environmentId === "") {
        // An unassigned recipient Docker no longer has holds no credential.
        row.targets.splice(row.targets.indexOf(target), 1);
        await persist();
        return "done";
      }
      if (state !== "running") target.state = "stopped";
      else {
        const env = environmentId ? await storage.getEnvironment(environmentId) : null;
        if (environmentId && env?.containerId !== containerId)
          throw new DeliveryError("Runtime changed");
        if (
          context.strictDockerOwner &&
          (await resolveContainerOwnership(containerId, context)).verdict !== "owned"
        ) {
          throw new DeliveryError("Container ownership unavailable");
        }
        const { global } = await storage.loadConfig();
        // A disposable agent-test profile never reads the host login.
        const token =
          context.runtimeFlavor === "agent-test" && global.containerGitHubCredential === "host-cli"
            ? undefined
            : await resolveContainerGitHubToken(global, runtime.gitHubCli);
        const unavailable = global.containerGitHubCredential === "host-cli" && !token;
        if (await superseded()) {
          target.state = before === "applying" ? "pending" : before;
          await persist();
          return "superseded";
        }
        // A distinct effect within one revision gets a newer generation, so
        // a delayed clear cannot undo a later successful write. Only the
        // recovery of an interrupted write of the same effect reuses one.
        const effect = unavailable ? "clear" : "token";
        const resume = interrupted && target.effect === effect && target.generation !== undefined;
        const generation = resume ? target.generation! : (target.generation ?? 0) + 1;
        Object.assign(target, { generation, effect });
        await persist();
        await runtime.prMonitor.viewerPermissions.rotateScope(`container:${containerId}`, () =>
          syncRuntimeGitHubCredential(
            env,
            containerId,
            token,
            context,
            undefined,
            intent ? { sequence: intent.sequence, generation, resume, unavailable } : undefined,
          ),
        );
        if (unavailable) {
          // The old access is cleared; the login can come back later.
          target.state = "failed";
          result.failed.push([environmentId, "GitHub account unavailable"]);
        } else {
          target.state = "updated";
          result.updated.push(environmentId);
        }
      }
    } catch (error) {
      failure = error;
      target.state = "failed";
      log.warn("github-delivery.target-failed", {
        environmentId,
        mode: start ? "start" : (mode as string),
        error: formatLogError(error, { message: false }),
      });
      result.failed.push([environmentId, "GitHub credential update failed"]);
    }
    if (mode !== "background") target.attempts = 0;
    target.retryAt = Date.now() + (delays[target.attempts] ?? 0);
    target.attempts++;
    await persist();
    // No `cause`: lifecycle logging would print its message, and the cause
    // is already logged above without one.
    if (start && failure)
      throw new Error(`GitHub credential update failed (${safeCause(failure)})`);
    return "done";
  });
}

/** Forgets unassigned recipients Docker confirms are gone. */
async function pruneRemovedRecipients(context: CommandContext, row: GitHubDelivery) {
  const gone = new Set<string>();
  for (const target of row.targets) {
    if (target.environmentId !== "") continue;
    if ((await containerState(target.containerId).catch(() => "unknown")) === "missing")
      gone.add(target.containerId);
  }
  if (gone.size === 0) return;
  await context.storage.githubDelivery.serialize(async (save) => {
    const stored = await context.storage.githubDelivery.read();
    if (!stored || stored.operationId !== row.operationId) return;
    const kept = stored.targets.filter((t) => t.environmentId !== "" || !gone.has(t.containerId));
    if (kept.length === stored.targets.length) return;
    stored.targets = kept;
    await save(stored);
  });
}

/** The registry writer drains the outbox even with no windows. The slow
 * sweep also observes config commits from a second backend on this store,
 * assignment changes, and containers started while no backend was watching. */
export class GitHubDeliveryWorker {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private closed = false;
  private dirty = false;
  private firstSweep = true;
  private started = new Set<string>();

  containerStarted(id: string) {
    if (this.closed || id.length > 128) return;
    if (this.started.size < 256) this.started.add(id);
    this.wake();
  }

  constructor(private readonly context: CommandContext) {}

  start() {
    this.context.storage.onGitHubIntent(this.wake);
    this.wake();
  }

  private wake = () => {
    if (this.closed) return;
    this.dirty = true;
    if (!this.running) this.schedule(0);
  };

  private schedule(delay: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.dirty = false;
      this.running = this.tick()
        .catch((error: unknown) => {
          log.warn("github-delivery.reconcile-failed", {
            error: formatLogError(error, { message: false }),
          });
          return 5000;
        })
        .then((next) => {
          this.running = undefined;
          if (!this.closed) this.schedule(this.dirty ? 0 : next);
        });
    }, delay);
    this.timer.unref();
  }

  private async tick() {
    const { storage, registryWriterLease } = this.context;
    const stopped = () => this.closed || registryWriterLease?.isHeld() === false;
    if (stopped()) return 5000;
    const started = this.started;
    this.started = new Set();
    const intent = await storage.githubIntent();
    if (!intent) return 15000;
    const current = await storage.githubDelivery.read();
    const assigned = await assignments(storage);
    if (current?.operationId === intent.operationId) {
      // A start the event stream did not deliver (the backend was down, or
      // the stream restarted) re-arms a waiting target once it runs. The
      // first sweep checks every outstanding target; later sweeps only those
      // last seen stopped, so a persistent failure keeps its bounded budget.
      for (const target of current.targets) {
        if (
          target.state === "updated" ||
          due(target, Date.now()) ||
          started.has(target.containerId)
        )
          continue;
        if (!this.firstSweep && target.state !== "stopped") continue;
        if ((await containerState(target.containerId).catch(() => "stopped")) === "running")
          started.add(target.containerId);
      }
    }
    this.firstSweep = false;
    if (current) await pruneRemovedRecipients(this.context, current);
    if (
      started.size > 0 ||
      current?.operationId !== intent.operationId ||
      membershipChanged(current, assigned) ||
      current.targets.some((t) => due(t, Date.now()))
    ) {
      await reconcileGithubDelivery(this.context, "background", stopped, started);
    }
    const row = await storage.githubDelivery.read();
    return (
      row?.targets.reduce(
        (delay, t) => (eligible(t) ? Math.min(delay, Math.max(0, t.retryAt - Date.now())) : delay),
        15000,
      ) ?? 15000
    );
  }

  async stop() {
    this.closed = true;
    this.context.storage.onGitHubIntent(undefined);
    clearTimeout(this.timer);
    await this.running;
  }
}
