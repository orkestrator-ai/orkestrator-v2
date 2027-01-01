import type {
  ClientEnvironment,
  EnvironmentsApi,
  EnvironmentAction,
  EnvironmentWork,
} from "@orkestrator/protocol/contract/domains/environments";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import { createUuid } from "@/lib/uuid";

/**
 * Client half of owner-managed environment work. Every mutation carries a
 * request key the owner issued the namespace for; a lost reply is recovered
 * by reading that exact key on the same installation, never by resending
 * under a new one.
 */

/** The owner accepted or may have accepted the launch, but this client could not confirm it. */
export class LaunchOutcomeUnknownError extends Error {
  readonly uncertain = true;
}

/** The owner recorded a definite failure. `environment` is set when it was created anyway. */
export class LaunchFailedError extends Error {
  constructor(
    message: string,
    readonly environment: ClientEnvironment | null,
    readonly stage: string,
  ) {
    super(message);
  }
}

/** The owner accepted the work and has not finished it. */
export class WorkInProgressError extends Error {}

/** The owner predates owner-managed work and answered "unknown command". */
function isOlderOwner(error: unknown, command: string): boolean {
  return incompatibility(error, command)?.code === "unknown-command";
}

type Key = { namespace: string; installationId: string; requestId: string };

/** Returns the request key, or `null` when the owner predates these commands. */
async function request(
  api: EnvironmentsApi,
  kind: EnvironmentAction,
  targetId: string,
  requestId = createUuid(),
): Promise<Key | null> {
  try {
    const { namespace, installationId } = await api.getEnvironmentWork({ kind, targetId });
    return { namespace, installationId, requestId };
  } catch (error) {
    if (isOlderOwner(error, "get_environment_work")) return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Unconfirmed launches: the same submission reuses its original request key,
// so a retry replays the owner's receipt instead of creating a second one.
// Only content-free identifiers are kept (no prompt, no attachment data).
// ---------------------------------------------------------------------------

const UNCERTAIN_STORAGE_KEY = "orkestrator.uncertain-launches.v1";
const MAX_UNCERTAIN_LAUNCHES = 32;
const UNCERTAIN_LAUNCH_TTL_MS = 24 * 60 * 60 * 1000;

type Uncertain = { namespace: string; requestId: string; at: number };

function readUncertain(): Map<string, Uncertain> {
  try {
    const raw = globalThis.localStorage?.getItem(UNCERTAIN_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return new Map();
    const now = Date.now();
    return new Map(
      parsed.filter(
        (entry): entry is [string, Uncertain] =>
          Array.isArray(entry) &&
          typeof entry[0] === "string" &&
          typeof entry[1]?.requestId === "string" &&
          typeof entry[1]?.namespace === "string" &&
          typeof entry[1]?.at === "number" &&
          now - entry[1].at < UNCERTAIN_LAUNCH_TTL_MS,
      ),
    );
  } catch {
    return new Map();
  }
}

const memoryUncertain = new Map<string, Uncertain>();

function uncertainLaunches(): Map<string, Uncertain> {
  const stored = readUncertain();
  for (const [slot, entry] of memoryUncertain) if (!stored.has(slot)) stored.set(slot, entry);
  return stored;
}

function saveUncertain(entries: Map<string, Uncertain>) {
  const kept = [...entries].slice(-MAX_UNCERTAIN_LAUNCHES);
  memoryUncertain.clear();
  for (const [slot, entry] of kept) memoryUncertain.set(slot, entry);
  try {
    globalThis.localStorage?.setItem(UNCERTAIN_STORAGE_KEY, JSON.stringify(kept));
  } catch {
    // Storage may be full or unavailable; the in-memory copy still covers reconnects.
  }
}

function rememberLaunch(slot: string, key: Key) {
  const entries = uncertainLaunches();
  entries.delete(slot);
  entries.set(slot, { namespace: key.namespace, requestId: key.requestId, at: Date.now() });
  saveUncertain(entries);
}

function forgetLaunch(slot: string) {
  const entries = uncertainLaunches();
  if (entries.delete(slot)) saveUncertain(entries);
  memoryUncertain.delete(slot);
}

/** Tests only: drop every remembered unconfirmed launch. */
export function forgetUncertainLaunches() {
  memoryUncertain.clear();
  try {
    globalThis.localStorage?.removeItem(UNCERTAIN_STORAGE_KEY);
  } catch {
    // Nothing to clear.
  }
}

/** A content-free fingerprint of a submission (FNV-1a, two seeds). */
function fingerprint(value: unknown): string {
  const text = JSON.stringify(value);
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ text.length;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ code, 0x5bd1e995) >>> 0;
  }
  return `${a.toString(16)}${b.toString(16)}`;
}

type Launch = Parameters<EnvironmentsApi["launchEnvironment"]>[0];
const SETTLED_BAD = new Set(["failed", "interrupted", "cancelled", "partial"]);

function failureOf(operation: EnvironmentWork) {
  return `Environment ${operation.kind} ${operation.state} during ${operation.stage}. ${
    operation.failure ?? "Review the environment."
  }`;
}

async function readEnvironment(api: EnvironmentsApi, environmentId: string) {
  const environment = await api.getEnvironment({ environmentId });
  return environment && !("finalPrState" in environment)
    ? ({ ...environment, ownerManagedLaunch: true } as ClientEnvironment)
    : null;
}

/**
 * Settles a launch whose reply was lost from the owner's record of this
 * exact request. Throws `LaunchOutcomeUnknownError` when that record cannot
 * be read or does not yet name a visible environment, `LaunchFailedError`
 * when the owner recorded a failure, and `original` when the owner has no
 * record of the request at all.
 */
async function recoverLaunch(
  api: EnvironmentsApi,
  kind: "create" | "fork",
  targetId: string,
  key: Key,
  original: unknown,
): Promise<ClientEnvironment> {
  const found = await api
    .getEnvironmentWork({ kind, targetId, requestId: key.requestId })
    .catch(() => null);
  if (!found)
    throw new LaunchOutcomeUnknownError(
      "The machine did not confirm whether the environment was created. Submitting the same form again checks that request instead of creating another.",
    );
  if (found.installationId !== key.installationId)
    throw new LaunchOutcomeUnknownError(
      "The owning installation changed before the result could be confirmed. Refresh the machine before creating another environment.",
    );
  const operation = found.operation;
  if (!operation) throw original;
  if (SETTLED_BAD.has(operation.state) || operation.actions.includes("review")) {
    const environment = operation.environmentId
      ? await readEnvironment(api, operation.environmentId).catch(() => null)
      : null;
    throw new LaunchFailedError(failureOf(operation), environment, operation.stage);
  }
  if (!operation.environmentId)
    throw new LaunchOutcomeUnknownError(
      "The machine accepted the request and is still preparing it. Submitting the same form again checks that request.",
    );
  let environment: ClientEnvironment | null;
  try {
    environment = await readEnvironment(api, operation.environmentId);
  } catch {
    throw new LaunchOutcomeUnknownError(
      "The machine accepted the request, but the environment could not be read yet. Submitting the same form again checks that request.",
    );
  }
  if (environment) return environment;
  if (operation.state === "succeeded")
    throw new LaunchFailedError(
      "The environment was created and has since been removed.",
      null,
      operation.stage,
    );
  throw new LaunchOutcomeUnknownError(
    "The machine reserved the environment but has not saved it yet. Submitting the same form again checks that request.",
  );
}

/** Older owners: fork and start with the legacy commands; a create cannot be split safely. */
async function legacyLaunch(
  api: EnvironmentsApi,
  environmentType: Launch["environmentType"],
  source: Launch["source"],
  start: boolean,
): Promise<ClientEnvironment> {
  if (source.kind === "create")
    throw new Error(
      "This machine runs an older Orkestrator that cannot accept a complete launch, so nothing was created. Update it, then create the environment again.",
    );
  const fork = await api.forkEnvironment({ environmentId: source.environmentId, environmentType });
  if (!start) return fork;
  try {
    await api.startEnvironmentBackground({ environmentId: fork.id });
  } catch (error) {
    throw new LaunchFailedError(
      `The fork was created but did not start. ${error instanceof Error ? error.message : String(error)}`,
      fork,
      "starting",
    );
  }
  return fork;
}

export async function launchOnOwner(
  api: EnvironmentsApi,
  environmentType: Launch["environmentType"],
  source: Launch["source"],
  start = true,
): Promise<ClientEnvironment> {
  const kind = source.kind;
  const targetId = source.kind === "create" ? source.projectId : source.environmentId;
  const fresh = await request(api, kind, targetId);
  if (!fresh) return legacyLaunch(api, environmentType, source, start);
  const slot = [
    fresh.installationId,
    kind,
    targetId,
    fingerprint({ environmentType, source, start }),
  ].join("|");
  const prior = uncertainLaunches().get(slot);
  // The same submission after an unconfirmed outcome replays its first request.
  const key = prior ? { ...fresh, namespace: prior.namespace, requestId: prior.requestId } : fresh;
  rememberLaunch(slot, key);
  try {
    const environment = await api.launchEnvironment({ ...key, environmentType, source, start });
    forgetLaunch(slot);
    return environment;
  } catch (error) {
    try {
      const environment = await recoverLaunch(api, kind, targetId, key, error);
      forgetLaunch(slot);
      return environment;
    } catch (outcome) {
      if (!(outcome instanceof LaunchOutcomeUnknownError)) forgetLaunch(slot);
      throw outcome;
    }
  }
}

export type LifecycleKind = Exclude<EnvironmentAction, "create" | "fork">;
export type LifecycleRow = {
  environmentId: string;
  operation: EnvironmentWork | null;
  /** Why the operation had to be read back. */
  lostReply?: unknown;
  /** What an older owner's command threw. Its `operation` says only that it failed. */
  error?: unknown;
};

/** Receipts read at once after a lost reply: each is a request of its own. */
const RECEIPT_READS = 2;

function legacyRow(kind: LifecycleKind, environmentId: string, failure?: unknown): LifecycleRow {
  return {
    environmentId,
    ...(failure === undefined ? {} : { error: failure }),
    operation: {
      operationId: `legacy:${kind}:${environmentId}`,
      revision: 0,
      stage: "completed",
      state: failure === undefined ? "succeeded" : "failed",
      kind,
      targetId: environmentId,
      environmentId,
      actions: failure === undefined ? [] : ["review"],
      ...(failure === undefined
        ? {}
        : { failure: failure instanceof Error ? failure.message : String(failure) }),
    },
  };
}

/**
 * Compatibility only: an owner on the previous release has no durable
 * lifecycle command, so its own legacy commands are the only way to act on
 * it. Restart there is stop then start, exactly as the previous release's
 * clients did; every owner with `run_environment_lifecycle` holds both
 * halves in one backend operation instead.
 */
async function legacyLifecycle(
  api: EnvironmentsApi,
  kind: LifecycleKind,
  environmentId: string,
  background: boolean,
) {
  const args = { environmentId };
  if (kind === "delete") return api.deleteEnvironment(args);
  if (kind === "stop") return api.stopEnvironment(args);
  if (kind === "restart") await api.stopEnvironment(args);
  if (background || kind === "restart") return api.startEnvironmentBackground(args);
  return api.startEnvironment(args);
}

/**
 * What the owner recorded for each environment after the answer to `key` was
 * lost. An owner that does not answer one read is not asked for the rest: each
 * could take as long again.
 */
async function recoverReceipts(
  api: EnvironmentsApi,
  kind: LifecycleKind,
  environmentIds: readonly string[],
  key: Key,
  lostReply: unknown,
  inTurn: ReadInTurn,
): Promise<LifecycleRow[]> {
  const rows = environmentIds.map((environmentId): LifecycleRow => ({
    environmentId,
    operation: null,
    lostReply,
  }));
  let next = 0;
  let answers = true;
  const readOn = async () => {
    while (answers && next < rows.length) {
      const row = rows[next++]!;
      try {
        const found = await inTurn(() =>
          api.getEnvironmentWork({
            kind,
            targetId: row.environmentId,
            requestId: key.requestId,
          }),
        );
        if (found.installationId === key.installationId) row.operation = found.operation;
      } catch {
        answers = false;
      }
    }
  };
  await Promise.all(Array.from({ length: RECEIPT_READS }, readOn));
  return rows;
}

/** Runs a read when its caller has a connection for it. */
type ReadInTurn = <T>(read: () => Promise<T>) => Promise<T>;

export async function runOnOwner(
  api: EnvironmentsApi,
  kind: LifecycleKind,
  environmentIds: readonly string[],
  background = false,
  inTurn: ReadInTurn = (read) => read(),
): Promise<readonly LifecycleRow[]> {
  const key = await request(api, kind, environmentIds[0]!);
  if (!key) {
    const rows: LifecycleRow[] = [];
    for (const environmentId of environmentIds) {
      try {
        await legacyLifecycle(api, kind, environmentId, background);
        rows.push(legacyRow(kind, environmentId));
      } catch (error) {
        if (environmentIds.length === 1) throw error;
        rows.push(legacyRow(kind, environmentId, error));
      }
    }
    return rows;
  }
  try {
    return await api.runEnvironmentLifecycle({ ...key, kind, environmentIds, background });
  } catch (error) {
    const recovered = await recoverReceipts(api, kind, environmentIds, key, error, inTurn);
    if (!recovered.some((row) => row.operation)) throw error;
    return recovered;
  }
}

export function checkLifecycle(operation: EnvironmentWork | null, background = false) {
  if (!operation) throw new Error("No confirmed receipt. Refresh the machine before trying again.");
  if (operation.actions.includes("review") || SETTLED_BAD.has(operation.state))
    throw new Error(failureOf(operation));
  if (!background && operation.state !== "succeeded" && operation.stage !== "setup")
    throw new WorkInProgressError("Operation still in progress. Refresh the environment.");
}

export async function runSingle(
  api: EnvironmentsApi,
  kind: LifecycleKind,
  id: string,
  background = false,
) {
  const rows = await runOnOwner(api, kind, [id], background);
  checkLifecycle(rows.find((row) => row.environmentId === id)?.operation ?? null, background);
}

/** A relative move, or the whole order on an owner that predates relative moves. */
export async function arrangeOnOwner(
  api: EnvironmentsApi,
  projectId: string,
  move: { activeId: string; overId: string; side: "before" | "after" },
  environmentIds: readonly string[],
) {
  try {
    return await api.arrangeEnvironment({ projectId, ...move });
  } catch (error) {
    if (!isOlderOwner(error, "arrange_environment")) throw error;
    return api.reorderEnvironments({ projectId, environmentIds: [...environmentIds] });
  }
}

/**
 * The owner's latest recorded work on each environment, for a client that
 * reloaded or reconnected. `null` when the owner predates the read.
 */
export async function observeOnOwner(
  api: EnvironmentsApi,
  environmentIds: readonly string[],
): Promise<readonly EnvironmentWork[] | null> {
  if (!environmentIds.length) return [];
  try {
    return (await api.listEnvironmentWork({ environmentIds: [...environmentIds] })).operations;
  } catch (error) {
    if (isOlderOwner(error, "list_environment_work")) return null;
    throw error;
  }
}
