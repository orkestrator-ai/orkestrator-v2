import { isBackendId } from "@orkestrator/protocol/federation";
import { repositoryHint } from "@orkestrator/protocol/node-summaries";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { getProjectsCommand } from "@orkestrator/protocol/contract/domains/projects";
import {
  fenceTicketBuildCommand,
  listBuildPipelinesCommand,
} from "@orkestrator/protocol/contract/domains/pipelines";
import { intentFingerprint } from "./public-api/operation-ledger.js";
import { buildAdmissionKey } from "./build-pipeline/index.js";
import { applyTicketFence } from "./ticket-fences.js";
import type { CopyEvidence, FencedCopy } from "./ticket-operations.js";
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
const MAX_EVIDENCE_COPIES = 500;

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
/**
 * Active and failed copies of every ticket in one project; complete ones never
 * block. Only the fields a copy is judged by are checked: a record whose
 * identity, phase, source or ticket cannot be read fails the scan closed, while
 * an unrelated field that fails stricter validation does not block the project.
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
    if (snapshot.phase === "complete" || (kind !== "kanban" && kind !== "linear")) continue;
    if (!text(snapshot.taskId)) throw new Error(unavailable);
    // The snapshot stores the assigned environment, not whether the caller
    // chose it. Only an explicit checkout contributes to the admission key,
    // and an explicit checkout is its own attempt.
    if (
      snapshot.environmentId &&
      snapshot.admissionKey ===
        buildAdmissionKey({
          ...(snapshot as BuildPipeline),
          existingEnvironmentId: snapshot.environmentId,
        })
    )
      continue;
    copies.push({
      kind,
      id: snapshot.taskId!,
      attempt: attemptKey(snapshot as BuildPipeline, nodeId),
      pipelineId: snapshot.id!,
      active: snapshot.phase !== "failed",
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
 * Throws when another copy of this ticket attempt is active (or may be, on
 * a machine that cannot answer). Returns the failed copies that the new
 * admission must fence. The destination's own active copy is left to its
 * build service, which returns it for the same admission key.
 */
export async function checkOtherCopies(
  context: CommandContext,
  self: string,
  destination: string,
  source: string,
  input: Input,
): Promise<FencedCopy[]> {
  if (input.existingEnvironmentId) return [];
  const { kind, id } = ticket(input);
  const wanted = attemptKey(input, destination);
  const fences: FencedCopy[] = [];
  const matches = (hint: string | undefined, nodeId: string, projectId: string) =>
    sourceIdentity(hint, nodeId, projectId, kind, id) === source;
  const judge = (nodeId: string, projectId: string, copies: readonly Copy[], online: boolean) => {
    for (const copy of copies) {
      if (copy.kind !== kind || copy.id !== id || copy.attempt !== wanted) continue;
      if (!online) throw new Error(`${unavailable} (${nodeId} may hold ${copy.pipelineId})`);
      if (!copy.active) fences.push({ nodeId, projectId, pipelineId: copy.pipelineId });
      else if (nodeId !== destination)
        throw new Error(`Build already reserved on ${nodeId} (${copy.pipelineId})`);
    }
  };
  for (const project of await context.storage.loadProjects()) {
    if (!matches(repositoryHint(project.gitUrl), self, project.id)) continue;
    const records = await context.storage.listBuildPipelines(project.id);
    judge(self, project.id, readCopies(self, project.id, records), true);
  }
  if (!context.nodePortal || context.nodes?.mode() !== "command") return fences;
  const evidence = await context.storage.publicOperations.ticketOperations(evidenceStore);
  for (const node of (await context.nodePortal.summaries()).nodes) {
    const nodeId = node.nodeId;
    // Project summaries may be initialising or truncated: read the list itself.
    let projects: unknown = null;
    try {
      projects = await link(context, nodeId).invokeCommand(getProjectsCommand, {});
    } catch {
      projects = null;
    }
    if (Array.isArray(projects)) {
      for (const project of projects as { id?: unknown; gitUrl?: unknown }[]) {
        if (typeof project?.id !== "string") throw new Error(unavailable);
        const hint = repositoryHint(typeof project.gitUrl === "string" ? project.gitUrl : "");
        if (!matches(hint, nodeId, project.id)) continue;
        const records = await link(context, nodeId).invokeCommand(listBuildPipelinesCommand, {
          projectId: project.id,
          omitDetail: true,
        });
        const copies = readCopies(nodeId, project.id, records);
        const kept = copies.slice(0, MAX_EVIDENCE_COPIES);
        remember(context, {
          key: JSON.stringify([nodeId, project.id]),
          nodeId,
          projectId: project.id,
          ...(hint ? { hint } : {}),
          readAt: Date.now(),
          truncated: kept.length < copies.length,
          copies: kept,
        });
        judge(nodeId, project.id, copies, true);
      }
      continue;
    }
    // Offline. Its own dispatch would fail, so only other machines matter.
    if (nodeId === destination) continue;
    // A truncated last-known list cannot show which of its projects match.
    if (node.truncated) throw new Error(`${unavailable} (${nodeId})`);
    const known = evidence.filter((row) => row.nodeId === nodeId);
    for (const project of node.projects) {
      if (!matches(project.repositoryHint, nodeId, project.ref.projectId)) continue;
      if (!known.some((row) => row.projectId === project.ref.projectId))
        throw new Error(`${unavailable} (${nodeId} was never read)`);
    }
    for (const row of known) {
      if (!matches(row.hint, nodeId, row.projectId)) continue;
      if (row.truncated) throw new Error(`${unavailable} (${nodeId})`);
      judge(nodeId, row.projectId, row.copies, false);
    }
  }
  return fences;
}

/** Fences, or releases, one failed copy on its owner. */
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
