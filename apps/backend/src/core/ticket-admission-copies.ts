import { isBackendId } from "@orkestrator/protocol/federation";
import { repositoryHint } from "@orkestrator/protocol/node-summaries";
import type { BuildPipeline, StartBuildPipelineInput } from "@orkestrator/protocol/build-pipeline";
import { getProjectsCommand } from "@orkestrator/protocol/contract/domains/projects";
import {
  fenceTicketBuildCommand,
  listBuildPipelinesCommand,
} from "@orkestrator/protocol/contract/domains/pipelines";
import { isInvalidNodeResponse, NodeUnavailableError } from "./nodes/index.js";
import { intentFingerprint } from "./public-api/operation-ledger.js";
import { buildAdmissionKey } from "./build-pipeline/index.js";
import { applyTicketFence } from "./ticket-fences.js";
import type { Admission, CopyEvidence, FencedCopy } from "./ticket-operations.js";
import type { CommandContext } from "./commands/index.js";

/**
 * Other machines' copies of a ticket build, read before the command node
 * admits a new one (docs/architecture/backend-operations.md, "Ticket build
 * admission"). Pipelines from before the admission ledger, or restarted by their
 * owner, still count.
 */

/**
 * What admission reads from a launch: the ticket, and what makes the launch a
 * separate attempt. A complete start and a revision-bound launch both qualify.
 */
export interface Input {
  readonly taskId?: unknown;
  readonly projectId?: unknown;
  readonly source?: unknown;
  readonly existingEnvironmentId?: unknown;
  readonly featurePlanId?: unknown;
  readonly delegationBaseBranch?: unknown;
  readonly delegationBaseCommit?: unknown;
}
export type RecoveryContext = Pick<CommandContext, "nodes" | "storage">;
export const unavailable =
  "Build owner unavailable or outcome unknown. Refresh the ticket before starting another build.";
/** Proves no pipeline ran for this request, so its reservation can be released. */
export const NOT_STARTED = "ticket-build-not-started";
export function notStarted(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return Object.assign(new Error(message), { code: NOT_STARTED });
}
export function isNotStarted(error: unknown) {
  return error instanceof Error && "code" in error && error.code === NOT_STARTED;
}
const evidenceStore = "ticket-evidence";
/** Copies one evidence row keeps in full. */
export const MAX_EVIDENCE_COPIES = 500;
/** Compact identities one evidence row keeps for the copies past those. */
export const MAX_EVIDENCE_OVERFLOW = 2000;

export function link(context: RecoveryContext, nodeId: string) {
  const target =
    isBackendId(nodeId) && context.nodes?.mode() === "command" && context.nodes.link(nodeId);
  if (!target) throw new Error(unavailable);
  return target;
}
export function sourceIdentity(
  hint: string | undefined,
  nodeId: string,
  projectId: string,
  kind: string,
  id: string,
) {
  return intentFingerprint("build.launch", [
    hint ? ["repository", hint] : [nodeId, projectId],
    kind,
    id,
  ]);
}
export function ticket(input: Input) {
  const source = input.source;
  if (
    !source ||
    typeof source !== "object" ||
    !("type" in source) ||
    typeof input.projectId !== "string"
  )
    throw new Error("Expected a ticket build");
  const id =
    source.type === "kanban" && "taskId" in source
      ? source.taskId
      : source.type === "linear" && "issueId" in source
        ? source.issueId
        : null;
  if (typeof id !== "string" || input.taskId !== id) throw new Error("Inconsistent build ticket");
  return { kind: String(source.type), id, projectId: input.projectId };
}
export function attemptKey(input: Input, nodeId: string) {
  const clean = (value: unknown) => (typeof value === "string" ? value.trim() || null : null);
  const environment = clean(input.existingEnvironmentId);
  return intentFingerprint("build.launch", [
    environment ? [nodeId, environment] : null,
    clean(input.featurePlanId),
    clean(input.delegationBaseBranch),
    clean(input.delegationBaseCommit)?.toLowerCase() ?? null,
  ]);
}

type Copy = CopyEvidence["copies"][number];
const text = (value: unknown) => typeof value === "string";
/** A copy's ticket attempt in 32 hex characters, for evidence past the detailed list. */
export function evidenceIdentity(copy: Pick<Copy, "kind" | "id" | "attempt">) {
  return intentFingerprint("build.launch", ["copy", copy.kind, copy.id, copy.attempt]).slice(0, 32);
}
/**
 * The evidence row for one complete read: the first copies in full, then the
 * attempts of the rest, so a conflict seen online survives the cut.
 */
export function evidenceRow(
  nodeId: string,
  projectId: string,
  hint: string | undefined,
  readAt: number,
  copies: readonly Copy[],
): CopyEvidence {
  const kept = copies.slice(0, MAX_EVIDENCE_COPIES);
  const rest = new Set(copies.slice(MAX_EVIDENCE_COPIES).map(evidenceIdentity));
  const overflow = [...rest].slice(0, MAX_EVIDENCE_OVERFLOW);
  return {
    key: JSON.stringify([nodeId, projectId]),
    nodeId,
    projectId,
    ...(hint ? { hint } : {}),
    readAt,
    truncated: overflow.length < rest.size,
    copies: kept,
    ...(overflow.length ? { overflow } : {}),
  };
}
/** A peer's own failure to answer, as opposed to an answer it gave. */
class UnreadablePeer extends Error {
  constructor(readonly original: unknown) {
    super(unavailable);
  }
}
/** The admission key an owner's build service would give this launch, or null. */
function launchAdmissionKey(input: Input) {
  try {
    return buildAdmissionKey(input as StartBuildPipelineInput);
  } catch {
    return null;
  }
}
/**
 * Every ticket copy in one project: active ones block, failed and complete
 * ones (a complete build's step can still be restarted) are fenced. Only the
 * fields a copy is judged by are checked: a record whose identity, phase,
 * source or ticket cannot be read fails the scan closed, while an unrelated
 * field that fails stricter validation does not block the project.
 */
function readCopies(nodeId: string, projectId: string, records: unknown): Copy[] {
  if (!Array.isArray(records)) throw new Error(unavailable);
  const copies: Copy[] = [];
  for (const record of records as unknown[]) {
    const snapshot = (record as { snapshot?: unknown } | null)?.snapshot as
      Partial<BuildPipeline> | null | undefined;
    if (
      !snapshot ||
      typeof snapshot !== "object" ||
      !text(snapshot.id) ||
      snapshot.projectId !== projectId ||
      !text(snapshot.phase)
    )
      throw new Error(unavailable);
    const source: unknown = snapshot.source;
    if (source !== undefined && (typeof source !== "object" || source === null))
      throw new Error(unavailable);
    const kind = snapshot.source?.type;
    if (kind !== "kanban" && kind !== "linear") continue;
    if (!text(snapshot.taskId)) throw new Error(unavailable);
    // The snapshot stores the assigned environment, not whether the caller
    // chose it. Only an explicit checkout contributes to the admission key,
    // and an explicit checkout is its own attempt on its own machine.
    const checkout = {
      ...(snapshot as BuildPipeline),
      existingEnvironmentId: snapshot.environmentId,
    };
    const explicit =
      !!snapshot.environmentId && snapshot.admissionKey === launchAdmissionKey(checkout);
    copies.push({
      kind,
      id: snapshot.taskId!,
      attempt: attemptKey(explicit ? checkout : (snapshot as BuildPipeline), nodeId),
      pipelineId: snapshot.id!,
      active: snapshot.phase !== "failed" && snapshot.phase !== "complete",
      ...(text(snapshot.admissionKey) ? { admissionKey: snapshot.admissionKey } : {}),
    });
  }
  return copies;
}
function remember(context: RecoveryContext, entry: CopyEvidence) {
  try {
    context.storage.publicOperations.editTicketOperations(evidenceStore, (rows) => {
      const at = rows.findIndex(
        (row) => row.nodeId === entry.nodeId && row.projectId === entry.projectId,
      );
      if (at === -1) rows.push(entry);
      else rows[at] = entry;
    });
  } catch {
    /* Evidence is an optimisation for offline machines; a failed write keeps the last read. */
  }
}

/**
 * How long a machine other than the destination has to list its copies before
 * it counts as one that cannot answer. A coordinator's start waits for this scan
 * within `REMOTE_ANSWER_MS`, so one slow machine must not use up that time.
 */
export const PEER_READ_MS = 10_000;

/** One peer's copies: each project read in full, and what stopped the rest. */
interface PeerAnswer {
  readonly nodeId: string;
  readonly reads: readonly { row: CopyEvidence; copies: readonly Copy[] }[];
  readonly failure?: { readonly error: unknown };
}

/** Reads and remembers one peer's copies, within `limitMs` in all. Never rejects. */
async function readPeer(
  context: CommandContext,
  nodeId: string,
  matches: (hint: string | undefined, nodeId: string, projectId: string) => boolean,
  limitMs: number | undefined,
): Promise<PeerAnswer> {
  const until = limitMs === undefined ? undefined : Date.now() + limitMs;
  const timeLeft = () =>
    until === undefined ? {} : { timeoutMs: Math.max(1, until - Date.now()) };
  // A failure to get an answer (offline, lost, refused, an HTTP or version
  // error) is the peer's; an answer it gave that cannot be read is not.
  const ask = async <T>(read: () => Promise<T>): Promise<T> => {
    try {
      return await read();
    } catch (error) {
      throw isInvalidNodeResponse(error) ? error : new UnreadablePeer(error);
    }
  };
  const reads: { row: CopyEvidence; copies: readonly Copy[] }[] = [];
  try {
    // Project summaries may be initialising or truncated: read the list itself.
    const target = isBackendId(nodeId) && context.nodes?.link(nodeId);
    if (!target) throw new UnreadablePeer(new NodeUnavailableError(unavailable));
    const projects: unknown = await ask(() =>
      target.invokeCommand(getProjectsCommand, {}, timeLeft()),
    );
    if (!Array.isArray(projects)) throw new Error(unavailable);
    for (const project of projects as { id?: unknown; gitUrl?: unknown }[]) {
      if (typeof project?.id !== "string") throw new Error(unavailable);
      const projectId = project.id;
      const hint = repositoryHint(typeof project.gitUrl === "string" ? project.gitUrl : "");
      if (!matches(hint, nodeId, projectId)) continue;
      // Taken before the read: a build recorded after it is newer than this evidence.
      const readAt = Date.now();
      const records = await ask(() =>
        target.invokeCommand(
          listBuildPipelinesCommand,
          { projectId, omitDetail: true },
          timeLeft(),
        ),
      );
      const copies = readCopies(nodeId, projectId, records);
      const row = evidenceRow(nodeId, projectId, hint, readAt, copies);
      remember(context, row);
      reads.push({ row, copies });
    }
    return { nodeId, reads };
  } catch (error) {
    return { nodeId, reads, failure: { error } };
  }
}

/**
 * Throws when another copy of this ticket attempt is active (or may be, on
 * a machine that cannot answer). Returns the failed and complete copies that
 * the new admission must fence. Only the destination project's own active
 * copy under the launch's admission key is left to its build service, which
 * returns it for the same key. An explicit checkout is its own attempt on the
 * destination, so only the destination is read for it.
 */
export async function checkOtherCopies(
  context: CommandContext,
  self: string,
  destination: string,
  source: string,
  input: Input,
): Promise<FencedCopy[]> {
  const { kind, id, projectId: destinationProject } = ticket(input);
  const explicit =
    typeof input.existingEnvironmentId === "string" && !!input.existingEnvironmentId.trim();
  const wanted = attemptKey(input, destination);
  const ownKey = launchAdmissionKey(input);
  const fences: FencedCopy[] = [];
  const matches = (hint: string | undefined, nodeId: string, projectId: string) =>
    sourceIdentity(hint, nodeId, projectId, kind, id) === source;
  const wantedIdentity = evidenceIdentity({ kind, id, attempt: wanted });
  const judge = (nodeId: string, projectId: string, copies: readonly Copy[], online: boolean) => {
    for (const copy of copies) {
      if (copy.kind !== kind || copy.id !== id || copy.attempt !== wanted) continue;
      if (!online) throw new Error(`${unavailable} (${nodeId} may hold ${copy.pipelineId})`);
      if (!copy.active) fences.push({ nodeId, projectId, pipelineId: copy.pipelineId });
      else if (
        nodeId !== destination ||
        projectId !== destinationProject ||
        !ownKey ||
        copy.admissionKey !== ownKey
      )
        throw new Error(`Build already reserved on ${nodeId} (${copy.pipelineId})`);
    }
  };
  if (!explicit || destination === self)
    for (const project of await context.storage.loadProjects()) {
      if (!matches(repositoryHint(project.gitUrl), self, project.id)) continue;
      const records = await context.storage.listBuildPipelines(project.id);
      judge(self, project.id, readCopies(self, project.id, records), true);
    }
  if (!context.nodePortal || context.nodes?.mode() !== "command") return fences;
  const evidence = await context.storage.publicOperations.ticketOperations(evidenceStore);
  const admissions = await context.storage.publicOperations.ticketOperations("ticket-admissions");
  const peers = (await context.nodePortal.summaries()).nodes
    .map((node) => node.nodeId)
    .filter((nodeId) => !explicit || nodeId === destination);
  // Read together, so several slow machines cost one wait rather than one each.
  const answers = await Promise.all(
    peers.map((nodeId) =>
      readPeer(context, nodeId, matches, nodeId === destination ? undefined : PEER_READ_MS),
    ),
  );
  for (const { nodeId, reads, failure } of answers) {
    // Projects this pass read in full, judged online.
    const fresh = new Map<string, CopyEvidence>();
    for (const { row, copies } of reads) {
      fresh.set(row.projectId, row);
      judge(nodeId, row.projectId, copies, true);
    }
    if (!failure) continue;
    // The destination must answer, and an answer that cannot be read or a
    // malformed record stops the launch. Any other peer that cannot answer
    // falls back to what was last seen there.
    const { error } = failure;
    const unreadable = error instanceof UnreadablePeer;
    if (nodeId === destination || !unreadable) throw unreadable ? error.original : error;
    // A shared repository or incomplete inventory is not a claim on every
    // ticket. Only positive evidence of this attempt can block another node.
    // A project read in full before the connection failed keeps that read.
    const known = [
      ...fresh.values(),
      ...evidence.filter((row) => row.nodeId === nodeId && !fresh.has(row.projectId)),
    ];
    for (const row of known) {
      if (fresh.has(row.projectId) || !matches(row.hint, nodeId, row.projectId)) continue;
      judge(nodeId, row.projectId, row.copies, false);
      if (row.overflow?.includes(wantedIdentity))
        throw new Error(`${unavailable} (${nodeId} may hold a copy in ${row.projectId})`);
    }
    // A build this node admitted there after the last read (it may have
    // failed or finished since, and can be restarted offline) is a copy
    // until a newer read of that project resolves it. This pass's own read
    // judged every copy online, so it resolves the dispatch even when cut.
    for (const row of admissions) {
      if (!dispatchedCopy(row, self, nodeId, source, wanted) || fresh.has(row.projectId)) continue;
      const read = known.find((item) => item.projectId === row.projectId);
      if (!read || read.truncated || read.readAt <= (row.dispatchedAt ?? 0))
        throw new Error(`${unavailable} (${nodeId} may hold ${row.pipelineId})`);
    }
  }
  return fences;
}

/** An admission of this attempt that handed a recorded build to `nodeId`. */
function dispatchedCopy(
  row: Admission,
  self: string,
  nodeId: string,
  source: string,
  attempt: string,
) {
  return (
    row.installationId === self &&
    row.nodeId === nodeId &&
    row.source === source &&
    row.attempt === attempt &&
    !!row.pipelineId &&
    !(row.state === "failed" && (row.stage === "rejected" || row.stage === "absent"))
  );
}

/**
 * Keeps the last read of `row`'s machine current with a build this node
 * recorded there, so the evidence still shows it once the machine is offline.
 * Only an existing read is updated: a partial one would vouch for the rest of
 * that project's tickets.
 */
export function noteDispatchedCopy(
  context: RecoveryContext,
  row: Admission,
  pipeline: Pick<BuildPipeline, "id" | "phase">,
) {
  if (row.nodeId === row.installationId || !row.kind || !row.ticketId) return;
  const copy: Copy = {
    kind: row.kind,
    id: row.ticketId,
    attempt: row.attempt,
    pipelineId: pipeline.id,
    active: pipeline.phase !== "failed" && pipeline.phase !== "complete",
  };
  try {
    context.storage.publicOperations.editTicketOperations(evidenceStore, (rows) => {
      const read = rows.find(
        (item) => item.nodeId === row.nodeId && item.projectId === row.projectId,
      );
      if (!read) return;
      const at = read.copies.findIndex((item) => item.pipelineId === copy.pipelineId);
      if (at !== -1) read.copies[at] = { ...read.copies[at]!, active: copy.active };
      else if (read.copies.length < MAX_EVIDENCE_COPIES) read.copies.push(copy);
      else {
        const identity = evidenceIdentity(copy);
        const overflow = (read.overflow ??= []);
        if (overflow.includes(identity)) return;
        if (overflow.length < MAX_EVIDENCE_OVERFLOW) overflow.push(identity);
        else read.truncated = true;
      }
    });
  } catch {
    /* The admission ledger still holds the build until the next read. */
  }
}

/** Fences, or releases, one failed or complete copy on its owner. */
export async function fenceCopy(
  context: RecoveryContext,
  self: string,
  copy: FencedCopy,
  operationId: string,
  release: boolean,
) {
  const fence = {
    controllerId: self,
    projectId: copy.projectId,
    pipelineId: copy.pipelineId,
    operationId,
  };
  if (copy.nodeId === self) return applyTicketFence(context.storage, fence, release);
  const result = await link(context, copy.nodeId).invokeCommand(fenceTicketBuildCommand, {
    ...fence,
    ownerId: copy.nodeId,
    release,
  });
  return result?.fenced === true;
}
