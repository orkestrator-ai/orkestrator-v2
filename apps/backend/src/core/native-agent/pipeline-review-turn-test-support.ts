/**
 * A build pipeline record with a sealed review package and one packaged
 * reviewer, for tests of native tabs attached to a pipeline session.
 */
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { reviewPackageArtifactPath } from "@orkestrator/protocol/review-artifacts";
import {
  PIPELINE_ID,
  pipelineSnapshot,
  stageSession,
} from "../build-pipeline/pipeline-worker-mail-test-support.js";
import type { PersistedBuildPipeline } from "../models.js";

export { PIPELINE_ID };

const SHA256 = "a".repeat(64);

export const REVIEW_PACKAGE_REFERENCE = {
  kind: "file" as const,
  id: "run-1",
  round: 1,
  preparedAt: "2026-12-03T00:00:00.000Z",
  targetBranch: "main",
  baseRef: "base",
  headRef: "head",
  filePath: reviewPackageArtifactPath("run-1", SHA256),
  sha256: SHA256,
  bytes: 10,
  changedFileCount: 1,
  limitations: [],
};

export const PACKAGED_REVIEWER = stageSession("review", { key: "reviewer" });
export const PIPELINE_VERIFIER = stageSession("verify", { key: "verifier" });

export function packagedReviewPipelineRecord(
  environmentId = "env-1",
  overrides: Partial<BuildPipeline> = {},
): PersistedBuildPipeline {
  const snapshot = pipelineSnapshot(
    environmentId,
    "project-1",
    [PACKAGED_REVIEWER, PIPELINE_VERIFIER],
    { phase: "reviewing", reviewPackage: REVIEW_PACKAGE_REFERENCE, ...overrides },
  );
  return {
    version: 1,
    id: snapshot.id,
    projectId: snapshot.projectId,
    environmentId: snapshot.environmentId,
    snapshot,
    updatedAt: snapshot.createdAt,
    revision: 1,
  };
}

/** The logical session key of a native tab attached to one pipeline session. */
export function pipelineSessionTabKey(environmentId: string, sessionKey: string): string {
  return `env-${environmentId}:build-pipeline-session:${PIPELINE_ID}:${sessionKey}`;
}
