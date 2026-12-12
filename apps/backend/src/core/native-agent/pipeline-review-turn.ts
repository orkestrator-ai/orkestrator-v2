/**
 * A native tab attached to a build pipeline's packaged reviewer.
 *
 * The pipeline sends every turn of a packaged review read-only
 * (`readOnlyReviewSendOptions`), and opens the reviewer in provider plan mode
 * only for that sandbox. A person can also open the same provider session in a
 * native tab (`build-pipeline-session:<pipelineId>:<sessionKey>`, see the web's
 * `pipelineSessionTabOptions`) and type into it. That message travels through
 * native dispatch, which would otherwise send it as an ordinary plan turn:
 * Codex would wrap it in the implementation-plan preamble and offer plan
 * approval, and a Build selection could even run it writable.
 *
 * The tab id alone is not trusted. The turn is treated as the reviewer's only
 * when the pipeline record confirms it: the pipeline belongs to the same
 * environment, holds a session with that key and the same provider session,
 * and that session reads the sealed review package.
 */
import { isBuildPipeline } from "@orkestrator/protocol/build-pipeline";
import type { NativeAgentExecutionPolicy } from "@orkestrator/protocol/native-agent";
import {
  readOnlyReviewSendOptions,
  readsReviewPackage,
  sessionAgent,
} from "../build-pipeline/index.js";
import type { PersistedBuildPipeline, PersistedNativeAgentSession } from "../models.js";

export const PIPELINE_SESSION_TAB_PREFIX = "build-pipeline-session:";

/** The pipeline and session key a pipeline session tab names, or null. */
export function pipelineSessionTabTarget(
  logicalSessionKey: string,
  environmentId: string,
): { pipelineId: string; sessionKey: string } | null {
  const prefix = `env-${environmentId}:${PIPELINE_SESSION_TAB_PREFIX}`;
  if (!logicalSessionKey.startsWith(prefix)) return null;
  const rest = logicalSessionKey.slice(prefix.length);
  const separator = rest.indexOf(":");
  if (separator <= 0 || separator === rest.length - 1) return null;
  return { pipelineId: rest.slice(0, separator), sessionKey: rest.slice(separator + 1) };
}

export interface PipelineReviewTurn {
  /** The provider session the pipeline record names for this reviewer. */
  providerSessionId: string;
  readOnly: true;
  mode: "plan";
  reviewShellPolicy?: NativeAgentExecutionPolicy;
}

/**
 * The read-only send options for a native turn in a verified pipeline
 * reviewer's tab, or undefined for every other session.
 */
export async function pipelineReviewTurn(
  session: Pick<
    PersistedNativeAgentSession,
    "environmentId" | "logicalSessionKey" | "providerSessionId" | "policy"
  >,
  getBuildPipeline: (pipelineId: string) => Promise<PersistedBuildPipeline | null>,
): Promise<PipelineReviewTurn | undefined> {
  const target = pipelineSessionTabTarget(session.logicalSessionKey, session.environmentId);
  if (!target) return undefined;
  const record = await getBuildPipeline(target.pipelineId);
  const pipeline = record?.snapshot;
  if (!record || !isBuildPipeline(pipeline)) return undefined;
  if (pipeline.environmentId !== session.environmentId) return undefined;
  const reviewer = pipeline.sessions.find(
    (candidate) =>
      candidate.sessionKey === target.sessionKey &&
      candidate.sdkSessionId === session.providerSessionId,
  );
  if (!reviewer || !readsReviewPackage(pipeline, reviewer.phase)) return undefined;
  return {
    providerSessionId: reviewer.sdkSessionId,
    mode: "plan",
    ...readOnlyReviewSendOptions(sessionAgent(pipeline, reviewer), session.policy),
  };
}
