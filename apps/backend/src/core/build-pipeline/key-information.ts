/**
 * The backend side of a Build Pipeline's key information
 * (`@orkestrator/protocol/build-pipeline-key-information`).
 *
 * Stage agents read and update it through the `get_key_information` and
 * `update_key_information` agent tools (`key-information-tools.ts`),
 * which reach the pipeline that owns the caller's environment through
 * {@link BuildPipelineKeyInformationHost}. Updates are locked mutations of the
 * pipeline record, so they never race a supervisor pass. The supervisor also
 * records each round's review issues and verification verdict here.
 */
import {
  isActiveBuildPhase,
  isBuildPipeline,
  isSupersededPipelineSession,
  type BuildPipeline,
  type PipelineCriterionResult,
  type PipelineRestartRequest,
  type PipelineSession,
  type TaskSnapshotCriterion,
} from "@orkestrator/protocol/build-pipeline";
import {
  applyKeyInformationPatch,
  recordKeyInformationReviewIssues,
  recordKeyInformationVerdict,
  type BuildPipelineKeyInformation,
  type KeyInformationAuthor,
  type KeyInformationPatch,
} from "@orkestrator/protocol/build-pipeline-key-information";
import {
  pipelineBuildOutcomeFromInput,
  type PipelineBuildOutcome,
  type PipelineBuildOutcomeInput,
} from "@orkestrator/protocol/build-pipeline-build-outcome";
import {
  pipelineWorkerSessionKey,
  pipelineWorkerTabId,
} from "@orkestrator/protocol/pipeline-worker-mail";
import type { StructuredReviewReport } from "@orkestrator/protocol/structured-review";
import { PHASE_ORDER, restartStepOrder } from "./rewind.js";
import type { PersistedBuildPipeline } from "../models.js";

/** How long an update waits for a supervisor pass to release the pipeline. */
export const KEY_INFORMATION_UPDATE_TIMEOUT_MS = 30_000;

export interface KeyInformationScope {
  environmentId: string;
  projectId: string;
  /** Backend-authenticated caller identity, never taken from tool input. */
  tabId?: string;
  workflowResultKey?: string;
}

/** What a stage agent sees: the pipeline it works for and the brief so far. */
export interface KeyInformationView {
  pipelineId: string;
  taskTitle: string;
  phase: BuildPipeline["phase"];
  /** One-based, as the UI shows it. */
  round: number;
  maxRounds: number;
  /** The stage an update from this caller is recorded as. */
  author: KeyInformationAuthor;
  keyInformation: BuildPipelineKeyInformation | null;
  /**
   * What the running Build turn reported about continuing to review, when it
   * reported anything. Absent outside a Build turn.
   */
  buildOutcome?: Pick<PipelineBuildOutcome, "continueReview" | "stopKind" | "stopReason">;
}

/**
 * Which fields of the update tool a caller is offered: all of them (`build`),
 * all but the Build outcome (`summary`), or also without the top-level
 * summary (`report`). Part of the `tools/list` cache key.
 */
export type KeyInformationOffer = "build" | "summary" | "report";

/** What the agent tools need from the build pipeline service. */
export interface BuildPipelineKeyInformationHost {
  /** What the caller is offered ({@link keyInformationOffer}), or false for neither tool. */
  offer(scope: KeyInformationScope): Promise<KeyInformationOffer | false>;
  /** The view of the pipeline that owns the environment, or null when none does. */
  read(scope: KeyInformationScope): Promise<KeyInformationView | null>;
  /**
   * Applies `patch` and, from a Build turn only, records `outcome`: whether
   * review and the stages after it should run. Nothing is written when either
   * is refused.
   */
  update(
    scope: KeyInformationScope,
    patch: KeyInformationPatch,
    outcome?: PipelineBuildOutcomeInput,
  ): Promise<KeyInformationView>;
}

const AUTHOR_BY_PHASE: Partial<Record<BuildPipeline["phase"], KeyInformationAuthor>> = {
  building: "build",
  reworking: "rework",
  "preparing-package": "package-preparation",
  reviewing: "review",
  "addressing-findings": "address-findings",
  verifying: "verify",
  "creating-pr": "pr",
  "resolving-conflicts": "resolve-conflicts",
};

/**
 * The stage an agent update is recorded as: the running phase, else the
 * current live session's phase (a paused or finished pipeline), else Build.
 */
export function keyInformationAuthor(pipeline: BuildPipeline): KeyInformationAuthor {
  const phase = pipeline.phase === "paused" ? pipeline.pausedFromPhase : pipeline.phase;
  const byPhase = phase ? AUTHOR_BY_PHASE[phase] : undefined;
  if (byPhase) return byPhase;
  const session = pipeline.sessions[pipeline.currentSessionIndex];
  if (session && !isSupersededPipelineSession(session)) return session.phase;
  return "build";
}

export function keyInformationView(pipeline: BuildPipeline): KeyInformationView {
  const outcome = runningBuildSession(pipeline)?.buildOutcome;
  return {
    pipelineId: pipeline.id,
    taskTitle: pipeline.taskTitle,
    phase: pipeline.phase,
    round: pipeline.iteration + 1,
    // A round asked for gaps alone is on the record but does not count.
    maxRounds: pipeline.maxIterations + (pipeline.changeTests?.gapRounds ?? 0),
    author: keyInformationAuthor(pipeline),
    keyInformation: pipeline.keyInformation ?? null,
    ...(outcome
      ? {
          buildOutcome: {
            continueReview: outcome.continueReview,
            ...(outcome.stopKind ? { stopKind: outcome.stopKind } : {}),
            ...(outcome.stopReason ? { stopReason: outcome.stopReason } : {}),
          },
        }
      : {}),
  };
}

/**
 * The Build session whose turn is running now, or undefined. Only that turn
 * may decide whether review runs: a later stage cannot stop the pipeline
 * through this channel, and a finished Build's decision was already acted on.
 */
function runningBuildSession(pipeline: BuildPipeline): PipelineSession | undefined {
  if (pipeline.phase !== "building") return undefined;
  const session = pipeline.sessions[pipeline.currentSessionIndex];
  return session && session.phase === "build" && !isSupersededPipelineSession(session)
    ? session
    : undefined;
}

/**
 * Records a Build turn's decision on its session. Throws, writing nothing,
 * when the caller is not a running Build turn or the report is incomplete.
 */
export function applyBuildOutcomeReport(
  pipeline: BuildPipeline,
  input: PipelineBuildOutcomeInput,
  at = new Date().toISOString(),
): void {
  const session = runningBuildSession(pipeline);
  if (!session) {
    throw new Error(
      "Only the Build stage, while its turn runs, can decide whether review continues. Leave `continueReview`, `stopKind` and `stopReason` out.",
    );
  }
  const outcome = pipelineBuildOutcomeFromInput(input, at);
  if ("error" in outcome) throw new Error(outcome.error);
  session.buildOutcome = outcome;
}

/**
 * The pipeline that owns an environment: an active one first, then the newest.
 * A pipeline of another project never matches, whatever its environment.
 */
export function pipelineRecordForEnvironment(
  records: readonly PersistedBuildPipeline[],
  scope: KeyInformationScope,
): BuildPipeline | null {
  const candidates = records
    .map((record) => record.snapshot)
    .filter(
      (snapshot): snapshot is BuildPipeline =>
        isBuildPipeline(snapshot) &&
        snapshot.environmentId === scope.environmentId &&
        snapshot.projectId === scope.projectId,
    );
  if (candidates.length === 0) return null;
  const newestFirst = [...candidates].sort(
    (left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt),
  );
  return newestFirst.find((pipeline) => isActiveBuildPhase(pipeline.phase)) ?? newestFirst[0]!;
}

/** The running phase whose own worker may write the top-level summary, by stage. */
const SUMMARY_WRITER_PHASES: Partial<Record<BuildPipeline["phase"], PipelineSession["phase"]>> = {
  building: "build",
  reworking: "rework",
  "addressing-findings": "address-findings",
};

const SUMMARY_STAGE_REFUSAL =
  "Only Build, Rework and Address Findings can write the top-level `summary`. Put this round's verdict in `verification.summary` with its checks.";

const SUMMARY_WORKER_REFUSAL =
  "Only the running Build, Rework or Address Findings stage's own worker can write the top-level `summary`, and this caller is not it (an earlier stage, another tab, or a connection that does not identify the stage). On a shared connection, pass the signed workflow or worker-mail capability from your turn instructions as `capability`. Put a round's verdict in `verification.summary`.";

/**
 * Whether `scope` is `session`'s own authenticated worker (its tab) or its
 * current dispatch (its structured result key, or the prompt the pipeline is
 * dispatching to it). Tool input never supplies the identity.
 */
export function callerOwnsPipelineSession(
  pipeline: BuildPipeline,
  session: PipelineSession,
  scope: KeyInformationScope,
): boolean {
  if (scope.tabId !== undefined && scope.tabId === pipelineWorkerTabId(session.sessionKey)) {
    return true;
  }
  return (
    scope.workflowResultKey !== undefined &&
    (scope.workflowResultKey === session.structuredRequestId ||
      (pipeline.activePromptContext?.sessionId === session.sdkSessionId &&
        pipeline.activePromptContext.requestId === scope.workflowResultKey))
  );
}

/**
 * The session whose worker may write the top-level summary now: the current
 * Build, Rework or Address Findings session of the phase the pipeline is
 * running, when `scope` is that session's own worker or dispatch. Undefined
 * for everyone else, including a stage the pipeline has moved past, whose
 * delayed update must not replace the outcome under the next stage's name.
 */
export function summaryWriterSession(
  pipeline: BuildPipeline,
  scope: KeyInformationScope,
): PipelineSession | undefined {
  const stage = SUMMARY_WRITER_PHASES[pipeline.phase];
  const session = pipeline.sessions[pipeline.currentSessionIndex];
  if (!stage || !session || session.phase !== stage || isSupersededPipelineSession(session)) {
    return undefined;
  }
  return callerOwnsPipelineSession(pipeline, session, scope) ? session : undefined;
}

/**
 * The running Build session, when `scope` is its authenticated worker or its
 * active dispatch: the only caller that may report a Build outcome.
 */
function buildOutcomeSession(
  pipeline: BuildPipeline,
  scope: KeyInformationScope,
): PipelineSession | undefined {
  const session = runningBuildSession(pipeline);
  if (!session) return undefined;
  const request = pipeline.activePromptContext;
  const ownsWorker = scope.tabId === pipelineWorkerTabId(session.sessionKey);
  const ownsDispatch =
    !!scope.workflowResultKey &&
    request?.sessionId === session.sdkSessionId &&
    request.requestId === scope.workflowResultKey;
  return ownsWorker || ownsDispatch ? session : undefined;
}

/** The recorded session, current or earlier, whose worker or dispatch `scope` is. */
function callerSession(
  pipeline: BuildPipeline,
  scope: KeyInformationScope,
): PipelineSession | undefined {
  const pending = pipeline.pendingPromptAttempt;
  return pipeline.sessions.find(
    (session) =>
      callerOwnsPipelineSession(pipeline, session, scope) ||
      (scope.workflowResultKey !== undefined &&
        pending?.sessionId === session.sdkSessionId &&
        pending.requestId === scope.workflowResultKey),
  );
}

/**
 * Whether `scope` may be given the pipeline's stage tools at all. A result
 * turn gets them only as a stage of this pipeline other than Review: its
 * attempt is on the record before its connection exists, so any other one (a
 * reviewer, a standalone Multi Review, a goal check) is not such a stage.
 * Review only reads the work and keeps no part of the record, whichever
 * connection it uses.
 */
export function callerMayUseStageTools(
  pipeline: BuildPipeline,
  scope: KeyInformationScope,
): boolean {
  const session = callerSession(pipeline, scope);
  return session ? session.phase !== "review" : scope.workflowResultKey === undefined;
}

/**
 * What `scope` is offered of the key information tools, by the checks an
 * update takes: the Build outcome for the running Build's own worker or
 * dispatch, the summary for {@link summaryWriterSession}. A paused stage
 * counts as running, because it can resume.
 *
 * A shared connection outlives a stage and lists its tools once, so it is
 * offered everything; the refusal says which stage may use a field. A worker
 * of this pipeline whose session is not on the record yet is judged by the
 * stage the pipeline is in.
 */
export function keyInformationOffer(
  pipeline: BuildPipeline,
  scope: KeyInformationScope,
): KeyInformationOffer | false {
  if (!scope.tabId && !scope.workflowResultKey) return "build";
  if (!callerMayUseStageTools(pipeline, scope)) return false;
  const sessionKey = scope.tabId ? pipelineWorkerSessionKey(scope.tabId) : null;
  if (sessionKey?.startsWith(`${pipeline.id}:`) && !callerSession(pipeline, scope)) {
    const author = keyInformationAuthor(pipeline);
    if (author === "review") return false;
    if (author === "build") return "build";
    return author === "rework" || author === "address-findings" ? "summary" : "report";
  }
  const live =
    pipeline.phase === "paused" && pipeline.pausedFromPhase
      ? { ...pipeline, phase: pipeline.pausedFromPhase }
      : pipeline;
  if (buildOutcomeSession(live, scope)) return "build";
  return summaryWriterSession(live, scope) ? "summary" : "report";
}

/**
 * `patch` without its top-level summary. A patch that carried nothing else
 * is refused with `refusal`, so the caller learns its update did nothing.
 */
function withoutSummary(patch: KeyInformationPatch, refusal: string): KeyInformationPatch {
  const { summary: _summary, ...rest } = patch;
  if (Object.values(rest).every((value) => value === undefined)) throw new Error(refusal);
  return rest;
}

/** Applies an agent's update to the pipeline, as its current stage and round. */
export function applyAgentKeyInformationUpdate(
  pipeline: BuildPipeline,
  patch: KeyInformationPatch,
  at = new Date().toISOString(),
): void {
  const author = keyInformationAuthor(pipeline);
  // A reporting stage can send its round summary at both levels. Keep the
  // round evidence without letting it replace the ticket's outcome.
  if (
    patch.summary !== undefined &&
    author !== "build" &&
    author !== "rework" &&
    author !== "address-findings"
  ) {
    patch = withoutSummary(patch, SUMMARY_STAGE_REFUSAL);
  }
  pipeline.keyInformation = applyKeyInformationPatch(pipeline.keyInformation, patch, {
    at,
    author,
    round: pipeline.iteration,
  });
}

/** Records the issues an accepted review of `session`'s round reported. */
export function recordReviewIssuesInKeyInformation(
  pipeline: BuildPipeline,
  session: Pick<PipelineSession, "iteration">,
  report: Pick<StructuredReviewReport, "issues">,
  at = new Date().toISOString(),
): void {
  pipeline.keyInformation = recordKeyInformationReviewIssues(
    pipeline.keyInformation,
    report.issues.map((issue) => ({ title: issue.title, severity: issue.severity })),
    { at, round: session.iteration },
  );
}

/** Records the verdict Verify returned for `session`'s round. */
export function recordVerdictInKeyInformation(
  pipeline: BuildPipeline,
  session: Pick<PipelineSession, "iteration">,
  verdict: {
    passed: boolean;
    rationale: string;
    criteria: readonly TaskSnapshotCriterion[];
    results: readonly PipelineCriterionResult[];
  },
  at = new Date().toISOString(),
): void {
  const text = new Map(verdict.criteria.map((criterion) => [criterion.id, criterion.text]));
  pipeline.keyInformation = recordKeyInformationVerdict(
    pipeline.keyInformation,
    {
      passed: verdict.passed,
      rationale: verdict.rationale,
      criteria: verdict.results.map((result) => ({
        text: text.get(result.id) ?? result.id,
        status: result.status,
        evidence: result.evidence,
      })),
    },
    { at, round: session.iteration },
  );
}

/**
 * After a restart rewinds the pipeline to `iteration`, drops only what the
 * restarted step and the steps after it record; what earlier steps wrote is
 * kept, because the restart does not run them again.
 *
 * - Later rounds' issues and verifications are dropped.
 * - The restarted round's issues are dropped when Review runs again (a
 *   restart at or before Review), and kept with their resolutions otherwise.
 * - The restarted round's verification is dropped unless the restart is past
 *   Verify (the PR stages run after a passing verification).
 * - The narrative sections, tests and update history are cleared only when
 *   Build itself runs again, since Build is the stage that writes them. Fix,
 *   Address and Verify amend them in place, and the code is not rewound by a
 *   restart, so what they recorded still describes the worktree the restarted
 *   step continues on. A code rewind is the exception: without section-level
 *   commit provenance, clear the narrative, tests and updates, and discard
 *   the target round's issues and verification as potentially superseded.
 */
export function pruneKeyInformationAfterRewind(
  pipeline: BuildPipeline,
  iteration: number,
  restart: PipelineRestartRequest,
  codeRewound = false,
): void {
  const info = pipeline.keyInformation;
  if (!info) return;
  const order = restartStepOrder(restart, pipeline);
  const keepRoundIssues = !codeRewound && order > PHASE_ORDER.review;
  const keepRoundVerification = !codeRewound && order > PHASE_ORDER.verify;
  const before = JSON.stringify(info);
  info.issues = info.issues.filter(
    (entry) => entry.round < iteration || (entry.round === iteration && keepRoundIssues),
  );
  info.verifications = info.verifications.filter(
    (entry) => entry.round < iteration || (entry.round === iteration && keepRoundVerification),
  );
  if (codeRewound || (restart.kind === "session" && restart.phase === "build")) {
    info.framing = "problem";
    delete info.summary;
    delete info.statement;
    delete info.context;
    delete info.solution;
    info.workDone = [];
    info.decisions = [];
    info.notDone = [];
    info.tests = [];
    info.updates = [];
  }
  if (JSON.stringify(info) !== before) info.updatedAt = new Date().toISOString();
}

/**
 * The agent tools' host over the pipeline records and the locked mutation.
 *
 * An update waits behind any supervisor pass holding the pipeline. One that
 * waits longer than `timeoutMs` is refused and marked so that, when the lock
 * is finally granted, it changes nothing: the caller was told it failed, and
 * a late write could replace an update it made since.
 */
export function createBuildPipelineKeyInformationHost(deps: {
  /** The pipeline records of the scope's environment (others are ignored). */
  listPipelines(scope: KeyInformationScope): Promise<readonly PersistedBuildPipeline[]>;
  mutate(
    pipelineId: string,
    mutation: (pipeline: BuildPipeline) => void | Promise<void>,
  ): Promise<BuildPipeline>;
  timeoutMs?: number;
}): BuildPipelineKeyInformationHost {
  const owner = async (scope: KeyInformationScope) =>
    pipelineRecordForEnvironment(await deps.listPipelines(scope), scope);
  return {
    async offer(scope) {
      const pipeline = await owner(scope);
      return pipeline ? keyInformationOffer(pipeline, scope) : false;
    },
    async read(scope) {
      const pipeline = await owner(scope);
      return pipeline ? keyInformationView(pipeline) : null;
    },
    async update(scope, patch, outcome) {
      const pipeline = await owner(scope);
      if (!pipeline) {
        throw new Error("No build pipeline owns this environment, so it has no key information.");
      }
      let abandoned = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          abandoned = true;
          reject(
            new Error(
              "The build pipeline is busy and the update was not applied. Call update_key_information again.",
            ),
          );
        }, deps.timeoutMs ?? KEY_INFORMATION_UPDATE_TIMEOUT_MS);
      });
      try {
        const updated = await Promise.race([
          deps.mutate(pipeline.id, (candidate) => {
            if (abandoned) throw new Error("The key information lock wait expired.");
            // The timeout bounds lock acquisition, not persistence. Once admitted,
            // await the write's actual result so a committed update cannot be
            // reported as abandoned. Promise.race observes late rejections too.
            clearTimeout(timer);
            // The outcome first: it is the half that can be refused, and a
            // refusal must leave the brief unchanged too.
            if (outcome) {
              if (!buildOutcomeSession(candidate, scope)) {
                throw new Error(
                  "Only the Build stage's authenticated active worker can report an outcome.",
                );
              }
              applyBuildOutcomeReport(candidate, outcome);
            }
            // The summary belongs to the running Build, Rework or Address
            // Findings worker. Checked here, under the lock, so an update
            // admitted after the stage changed cannot replace it; the rest of
            // a mixed update still applies. A refusal here throws, so the
            // outcome accepted above is not written either.
            const brief =
              patch.summary !== undefined && !summaryWriterSession(candidate, scope)
                ? withoutSummary(patch, SUMMARY_WORKER_REFUSAL)
                : patch;
            if (Object.values(brief).some((value) => value !== undefined)) {
              applyAgentKeyInformationUpdate(candidate, brief);
            }
          }),
          timeout,
        ]);
        return keyInformationView(updated);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
