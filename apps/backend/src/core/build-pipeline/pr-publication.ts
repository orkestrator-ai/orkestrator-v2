/**
 * Evidence the PR stage keeps on its session between supervisor passes.
 *
 * A publication check judges one workspace commit. Its answer (`pushed` or
 * `conflict`) is kept with that commit and origin's commit, so a later pass
 * can tell whether the answer still describes the branch, whether GitHub's
 * report is about the same commit, and whether a code rewind's force-push
 * already reached origin.
 */
import { createHash } from "node:crypto";
import {
  type BuildPipeline,
  type PipelineSession,
  isSupersededPipelineSession,
} from "@orkestrator/protocol/build-pipeline";
import type { PublicationEvidence } from "./branch-push.js";

/**
 * How long the PR stage waits, after a push was proven, for GitHub to show a
 * pull request for that commit and report whether it can merge. Past it the
 * stage fails with a retry: the PR session may have stopped before its
 * GitHub write, and no other worker will make it.
 */
export const PR_PUBLICATION_WAIT_MS = 10 * 60_000;

/** Unpublished conflicts the resolver may take before the PR stage gives up. */
export const MAX_PR_CONFLICT_HANDOFFS = 3;

/**
 * Records a publication check on its PR session. Returns whether anything
 * changed, so an unchanged answer is not saved on every pass.
 */
export function recordPublication(
  session: PipelineSession,
  evidence: PublicationEvidence,
  at: string,
): boolean {
  const before = JSON.stringify([
    session.prPublication,
    session.prPublishedHead,
    session.prRemoteHead,
    session.prCheckedAt,
  ]);
  const sameCommit =
    session.prPublishedHead === evidence.head && session.prPublication === evidence.state;
  session.prPublication = evidence.state;
  session.prPublishedHead = evidence.head;
  if (evidence.remoteHead) session.prRemoteHead = evidence.remoteHead;
  else delete session.prRemoteHead;
  if (!sameCommit || !session.prCheckedAt) session.prCheckedAt = at;
  return (
    before !==
    JSON.stringify([
      session.prPublication,
      session.prPublishedHead,
      session.prRemoteHead,
      session.prCheckedAt,
    ])
  );
}

/** A stable digest of a set of paths, independent of order. */
export function trackedChangesDigest(paths: readonly string[]): string {
  const hash = createHash("sha256");
  for (const entry of [...new Set(paths)].sort()) hash.update(entry).update("\0");
  return hash.digest("hex");
}

/** Whether the session's proven push has waited longer than {@link PR_PUBLICATION_WAIT_MS}. */
export function publicationWaitExpired(session: PipelineSession, now = Date.now()): boolean {
  if (session.prPublication !== "pushed" || !session.prCheckedAt) return false;
  return now - Date.parse(session.prCheckedAt) > PR_PUBLICATION_WAIT_MS;
}

/** Whether origin held the judged workspace commit when the session was checked. */
export function sessionPushedHead(session: PipelineSession): boolean {
  return session.prPublishedHead !== undefined && session.prRemoteHead === session.prPublishedHead;
}

/**
 * Unpublished conflicts handed to the resolver since the delivery stage last
 * failed. A failed PR or resolver session marks where the user's retry began:
 * a retry gets a fresh budget, as an explicit restart does by superseding.
 */
export function prConflictHandoffs(pipeline: Pick<BuildPipeline, "sessions">): number {
  let count = 0;
  for (let index = pipeline.sessions.length - 1; index >= 0; index -= 1) {
    const session = pipeline.sessions[index]!;
    if (isSupersededPipelineSession(session)) continue;
    if (session.phase !== "pr" && session.phase !== "resolve-conflicts") continue;
    if (session.status === "error") break;
    if (session.phase === "pr" && session.prPublication === "conflict") count += 1;
  }
  return count;
}

/** Whether a live PR session of the same round handed a conflict to the resolver before `session`. */
export function followsConflictHandoff(
  pipeline: Pick<BuildPipeline, "sessions">,
  session: PipelineSession,
): boolean {
  const index = pipeline.sessions.indexOf(session);
  return pipeline.sessions.some(
    (entry, position) =>
      position < index &&
      entry.phase === "pr" &&
      entry.iteration === session.iteration &&
      entry.prPublication === "conflict" &&
      !isSupersededPipelineSession(entry),
  );
}
