import { approvalOptions, denyApprovals } from "./approvals.js";
/**
 * Running one turn.
 *
 * The turn is where at-most-once matters. A prompt whose acknowledgement is
 * lost must never be re-sent on a guess, so this module keeps a durable
 * journal of every request id it has taken and refuses to reuse one whose
 * outcome a previous bridge process could not record.
 */
import { replayRecorder } from "./replay-recorder.js";
import {
  agentSystemInstructions,
  gitHubRepositoryInstruction,
} from "@orkestrator/protocol/agent-system-instructions";
import { noteSummarizeRun } from "./compaction-notes.js";
import type { GitHubRepositoryRef } from "@orkestrator/protocol/github-repository";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { boundedWaitOrThrow } from "@orkestrator/protocol/node/bounded-wait";
import { readRepositoryInstructions } from "@orkestrator/protocol/node/repository-instructions";
import { readWorkspaceGitHubRepository } from "@orkestrator/protocol/node/workspace-github-repository";
import { wrapSystemInstructions } from "@orkestrator/protocol/review-evidence-frames";
import { tryParseStructuredOutputText } from "@orkestrator/protocol/structured-output";
import type {
  NativeAgentInterruptionSource,
  NativeAgentPricingTier,
  NativeAgentTurnUsage,
} from "@orkestrator/protocol/native-agent";
import type { ModelSelection, SDKAgent, SDKImage, TokenUsage } from "@cursor/sdk";
import {
  CANCEL_ACK_TIMEOUT_MS,
  CATALOG_TIMEOUT_MS,
  MAX_MODEL_ID_BYTES,
  MAX_PROMPT_JOURNAL,
  MAX_RUN_TOOL_NAMES,
  MAX_STRUCTURED_RESULT_BYTES,
  PROMPT_TIMEOUT_MS,
  PROVIDER,
  workingDirectory,
} from "./config.js";
import { randomUUID } from "node:crypto";
import { trackTurnEvidence, type TurnEvidence } from "./change-evidence.js";
import { trackCommandChanges } from "./command-changes.js";
import { cursorAppliedPolicy } from "./execution-policy.js";
import {
  instructionsDelivered,
  instructionsDigest,
  noteAgentContextDropped,
} from "./instructions-delivery.js";
import { modelSelection } from "./models.js";
import { schedulePersist } from "./persistence.js";
import { setStructuredResult } from "./structured-results.js";
import { sessionChanged, stateChanged } from "./state-revision.js";

export { setStructuredResult } from "./structured-results.js";
import { createRunDiagnostics, type CursorRunDiagnostics } from "./run-diagnostics.js";
import {
  applyInteractionUpdate,
  applyStreamUsage,
  completeStreamedProse,
  endStepBeforeAnswer,
  settleAbandonedToolParts,
  settleBackgroundChildren,
  usageLowerBound,
  appendInterruptionNotice,
} from "./translate.js";
import { clearConnectionState, connectionStateListener } from "./connection-state.js";
import { clearRateLimitAfterSuccess, recordTurnFailure } from "./provider-failure.js";
import { boundTranscript, rowChanged, turnStartIndex } from "./transcript.js";
import {
  mergeAccountWindows,
  peekPlanAccountWindows,
  schedulePlanAccountRefresh,
} from "./plan-usage.js";
import {
  type BridgeMessage,
  type JsonObject,
  type PromptJournalEntry,
  type SessionState,
  type TurnUsage,
  CURSOR_COST_SOURCE,
  isObject,
  nonBlank,
  turnTokenTotal,
} from "./state.js";

const log = createLogger("bridge.cursor");

export const STRUCTURED_PROMPT_INSTRUCTION_PREFIX = "End your turn with exactly one JSON value";

export function structuredPromptInstruction(schema: JsonObject): string {
  return `${STRUCTURED_PROMPT_INSTRUCTION_PREFIX} matching this JSON Schema. That final message must be the JSON value alone, with no Markdown fence and no commentary around it.\n\nBefore that final message you may send ordinary prose progress updates. Keep them plain sentences: never send a JSON object or array as a progress update, and never draft or preview the final value.\n\n${JSON.stringify(schema)}`;
}

export interface DispatchInput {
  prompt: string;
  images: Array<{ mimeType: string; data: string }>;
  schema?: JsonObject;
  requestId?: string;
  /** Transcript user message claimed before SDK dispatch. */
  userMessageId?: string;
  /**
   * An `agent.summarize()` run rather than a prompt. Its result is the summary,
   * which belongs on the compaction boundary, not in the transcript as prose.
   */
  compaction?: true;
}

export interface DispatchHandle {
  /** Settles when the turn reaches a terminal state. Never rejects. */
  completion: Promise<void>;
}

/**
 * The general instructions this prompt must carry, or undefined when the agent
 * it goes to already holds them (`instructions-delivery.ts`). A read-only
 * coordinator session never gets them: it delegates every file it would write.
 */
export function generalInstructionsFor(
  state: Pick<SessionState, "policy" | "readOnly" | "generalInstructions">,
  agentId: string | undefined,
  repository?: GitHubRepositoryRef,
): string | undefined {
  if (cursorAppliedPolicy(state).id === "coordinator-read-only") return undefined;
  const text = agentSystemInstructions([gitHubRepositoryInstruction(repository) ?? ""]);
  return instructionsDelivered(state, agentId, text) ? undefined : text;
}

/**
 * The text a turn sends: the user's prompt, then Orkestrator's instructions in
 * a system-instructions frame, then a structured turn's schema contract.
 *
 * Cursor's SDK has nothing that adds to its system prompt: `systemPrompt`
 * replaces Cursor's whole harness prompt and is enabled per account. So the
 * frame carries the instructions every other provider receives as system
 * text, once per agent (`generalInstructionsFor`): again for a new agent (a
 * failed resume falls back to one) and after any compaction the bridge sees.
 * `repositoryInstructions` is the checkout's AGENTS.md for an agent that does
 * not load it itself; it is large, so the caller sends it once per agent
 * (`repositoryInstructionsFor`). The frame follows the user's words so they
 * still lead the message. The live row stores the prompt alone, and a history
 * reload strips the frame (`historicUserTexts`).
 */
export function cursorPromptText(
  state: Pick<SessionState, "policy" | "readOnly">,
  input: Pick<DispatchInput, "prompt" | "schema">,
  repositoryInstructions?: string,
  // `null`: the agent already holds them. Omitted: send them.
  generalInstructions: string | null = agentSystemInstructions(),
): string {
  const parts = [
    cursorAppliedPolicy(state).id === "coordinator-read-only" ? "" : (generalInstructions ?? ""),
    cursorAppliedPolicy(state).id === "coordinator-read-only" ? "" : (repositoryInstructions ?? ""),
  ].filter((part) => part.length > 0);
  return [
    input.prompt,
    parts.length > 0 ? wrapSystemInstructions(...parts) : "",
    input.schema ? structuredPromptInstruction(input.schema) : "",
  ]
    .filter((part) => part.length > 0)
    .join("\n\n");
}

/**
 * The checkout's AGENTS.md for this prompt, when the attached agent does not
 * load it itself and has not been sent it yet; undefined otherwise. Every
 * Writable sessions read AGENTS.md; read-only sessions exclude branch instructions.
 */
export async function repositoryInstructionsFor(
  state: Pick<
    SessionState,
    "agentId" | "loadsProjectRules" | "repositoryInstructionsAgentId" | "policy" | "readOnly"
  >,
  cwd: string = workingDirectory,
): Promise<string | undefined> {
  if (
    cursorAppliedPolicy(state).id === "coordinator-read-only" ||
    state.loadsProjectRules ||
    state.repositoryInstructionsAgentId === state.agentId
  ) {
    return undefined;
  }
  return readRepositoryInstructions(cwd);
}

/**
 * Hand the turn to the SDK and follow it to completion.
 *
 * Resolves as soon as the run has been *started*, handing back the rest of the
 * turn inside {@link DispatchHandle}. The wrapper is load-bearing: an async
 * function that returned the promise directly would have it flattened into its
 * own result, so the HTTP route would await the whole turn instead of
 * answering 202 the moment the request is provably on its way.
 */
export async function dispatchPrompt(
  state: SessionState,
  agent: SDKAgent,
  input: DispatchInput,
  cwd: string = workingDirectory,
): Promise<DispatchHandle> {
  const [repositoryInstructions, repository] = await Promise.all([
    repositoryInstructionsFor(state, cwd),
    readWorkspaceGitHubRepository(cwd),
  ]);
  // The agent this send reaches. When the live handle names a different
  // agent than the session records, neither can vouch for the other: send the
  // instructions and record nothing.
  const targetAgentId =
    state.agentId && (agent.agentId === undefined || agent.agentId === state.agentId)
      ? state.agentId
      : undefined;
  const generalInstructions = generalInstructionsFor(state, targetAgentId, repository);
  const text = cursorPromptText(state, input, repositoryInstructions, generalInstructions ?? null);
  // A compaction reported while `send` is in flight may already have dropped
  // what this text carries.
  const dropsBeforeSend = state.contextDrops ?? 0;
  const images: SDKImage[] = input.images.map((image) => ({
    data: image.data,
    mimeType: image.mimeType,
  }));

  const promptSequence = state.promptSequence;
  const diagnostics = createRunDiagnostics(state);
  // The backend's dispatch request id is the turn id it knows this turn by.
  const evidence = trackTurnEvidence(state.id, {
    turnId: input.requestId ?? `cursor-turn:${randomUUID()}`,
    mode: "live",
  });
  // Primes the worktree baseline now, before the run can execute anything.
  const commandChanges = trackCommandChanges(state, evidence);
  await commandChanges.ready;
  turnEvidence.set(state, evidence);
  evidence.start();
  replayRecorder?.prompt(state.id);
  const send = () =>
    agent.send(
      { text, ...(images.length > 0 ? { images } : {}) },
      {
        // Sent every turn rather than only at attach. The composer selection can
        // change in the same action that sends the prompt, and an agent is
        // created once but lives across many turns — without this, a model or
        // mode the user picked would not apply until something re-attached.
        model: modelSelection(state.composer),
        mode: state.composer.selectedModeId === "plan" ? "plan" : "agent",
        // Never awaited by the SDK's producer in a way that can stall the run,
        // and never awaited by us: every branch of `applyInteractionUpdate` is
        // synchronous, so a large transcript cannot back-pressure the agent.
        onDelta: ({ update }) => {
          replayRecorder?.frame(state.id, update);
          if (!turnStillOwned(state, promptSequence)) return;
          diagnostics?.delta(update);
          // Detached and total over any payload, so it can neither stall the
          // run nor stop the frame from reaching the transcript.
          evidence.observe(update);
          commandChanges.observe(update);
          try {
            applyInteractionUpdate(state, update);
          } catch (error) {
            diagnostics?.translationFailed();
            throw error;
          }
        },
        // Cursor's local executor owns custom-tool callbacks per run. Repeat
        // the attached map here so a resumed/recovered reviewer cannot retain
        // the tool descriptor while losing the callback and reporting
        // `Unknown custom tool` when it submits its workflow result.
        local: {
          ...(state.hostedMcpTools
            ? { ...state.agentLocalOptions, customTools: state.hostedMcpTools }
            : {}),
          // Not persisted by the SDK, and a send's `local` replaces the
          // agent's, so it is repeated on every send (`connection-state.ts`).
          ...approvalOptions(state, promptSequence),
          onConnectionStateChange: connectionStateListener(state),
        },
        ...(input.requestId ? { idempotencyKey: input.requestId } : {}),
      },
    );
  const run = await (diagnostics ? diagnostics.follow(send) : send()).catch((error) => {
    denyApprovals(state);
    diagnostics?.close("send-failed");
    commandChanges.close();
    // Whether the SDK started the run is unknown (the journal says the same).
    endTurnEvidence(state, evidence, { phase: "unknown", terminal: false });
    throw error;
  });
  diagnostics?.sent(run.id);
  if ((state.contextDrops ?? 0) === dropsBeforeSend) {
    // Sent (or there was none to send): this agent has the repository's
    // AGENTS.md until it is replaced or compacted.
    if (!state.loadsProjectRules) state.repositoryInstructionsAgentId = state.agentId;
    // Record only a frame that carried them. The terminal publication can
    // save this marker if nothing drops context before the turn settles.
    if (generalInstructions !== undefined && targetAgentId) {
      state.generalInstructions = {
        agentId: targetAgentId,
        digest: instructionsDigest(generalInstructions),
      };
    }
  }

  if (input.userMessageId) {
    const userMessage = state.messages.find((message) => message.id === input.userMessageId);
    if (userMessage?.role === "user") {
      userMessage.runId = run.id;
      rowChanged(state, userMessage);
    }
  }

  return followStartedRun(state, run, promptSequence, input, diagnostics, () => {
    commandChanges.close();
    // A turn that lost ownership (a close, a newer turn) settled no outcome.
    endTurnEvidence(state, evidence, { phase: "unknown", terminal: false });
  });
}

/**
 * Start the SDK's summarize run on a turn the caller has already claimed.
 *
 * It takes no options, so no `onDelta` reaches the transcript: the boundary
 * opens here and `followRun` settles it from the run's `summary` message and
 * terminal result. It rejects before the run starts when the agent has no saved
 * conversation or another run is active, so a rejection here is not ambiguous
 * the way a failed `send` is: nothing was journaled and nothing can be running.
 */
export async function dispatchCompaction(
  state: SessionState,
  agent: SDKAgent,
): Promise<DispatchHandle> {
  const promptSequence = state.promptSequence;
  const diagnostics = createRunDiagnostics(state);
  // A summary may drop the instructions and the AGENTS.md earlier prompts
  // carried; send them again.
  noteAgentContextDropped(state);
  const start = () => agent.summarize();
  const run = await (diagnostics ? diagnostics.follow(start) : start()).catch((error) => {
    denyApprovals(state);
    diagnostics?.close("send-failed");
    throw error;
  });
  diagnostics?.sent(run.id);
  noteSummarizeRun(run);
  applyInteractionUpdate(state, { type: "summary-started" });
  return followStartedRun(
    state,
    run,
    promptSequence,
    { prompt: "", images: [], compaction: true },
    diagnostics,
    () => undefined,
  );
}

/** Publish a started run's controls and follow it to its terminal state. */
async function followStartedRun(
  state: SessionState,
  run: Awaited<ReturnType<SDKAgent["send"]>>,
  promptSequence: number,
  input: DispatchInput,
  diagnostics: CursorRunDiagnostics | undefined,
  onSettled: () => void,
): Promise<DispatchHandle> {
  state.activeRun = run;
  // `/status` reports the run's id as `turnId`.
  stateChanged(state);
  const unsubscribeStatus = run.onDidChangeStatus((status) => {
    if (!turnStillOwned(state, promptSequence)) return;
    if (status === "running") state.status = "running";
    sessionChanged(state);
  });

  // Share only an in-flight cancellation. A later hard abort must reach the
  // provider again if the first cancellation did not stop the run.
  let cancelling: Promise<void> | undefined;
  state.turnCancelRequested = undefined;
  state.cancelTurn = () => {
    state.turnCancelRequested = true;
    denyApprovals(state);
    if (!cancelling) {
      const attempt = (async () => {
        await (diagnostics ? diagnostics.cancel(run, "user") : run.cancel().catch(() => undefined));
      })();
      const shared = attempt.finally(() => {
        if (cancelling === shared) cancelling = undefined;
      });
      cancelling = shared;
    }
    return cancelling;
  };

  // The user cancelled while `send` was still open, so this turn was stopped
  // before it had anything to stop. Honour it now rather than letting a turn
  // the user already abandoned run to completion. A session closed in that
  // window is the same case: the run exists only because `send` could not be
  // recalled, so it is stopped at once and followed to its end below.
  if (state.pendingCancelPromptSequence === promptSequence || state.closed) {
    state.pendingCancelPromptSequence = undefined;
    await state.cancelTurn();
  }

  // Never rejects: every terminal path is recorded on the session, and an
  // unobserved rejection here would take the whole bridge down.
  return {
    completion: followRun(
      state,
      run,
      promptSequence,
      input,
      PROMPT_TIMEOUT_MS,
      CANCEL_ACK_TIMEOUT_MS,
      diagnostics,
    ).finally(() => {
      if (state.promptSequence === promptSequence) denyApprovals(state);
      diagnostics?.close();
      onSettled();
      unsubscribeStatus();
      // A retry the run never reported recovering from ends with the run.
      clearConnectionState(state);
      if (state.activeRun === run) {
        state.activeRun = undefined;
        stateChanged(state);
      }
    }),
  };
}

/** The evidence of the turn each session is running, for its terminal path. */
const turnEvidence = new WeakMap<SessionState, TurnEvidence>();

function endTurnEvidence(
  state: SessionState,
  evidence: TurnEvidence | undefined,
  outcome: Parameters<TurnEvidence["end"]>[0],
): void {
  if (!evidence) return;
  evidence.end(outcome);
  if (turnEvidence.get(state) === evidence) turnEvidence.delete(state);
}

export interface FollowableRun {
  stream(): AsyncGenerator<unknown, void>;
  cancel(): Promise<void>;
  wait(): Promise<TerminalRunResult>;
}

interface TerminalRunResult {
  id?: string;
  requestId?: string;
  status: string;
  result?: string;
  error?: { message: string };
  durationMs?: number;
  model?: ModelSelection;
  usage?: TokenUsage;
}

/**
 * Drive the run to its terminal state.
 *
 * The stream is drained even though `onDelta` is what builds the transcript.
 * Draining is what guarantees the run makes progress in SDK versions where the
 * stream is the consumer that pulls it, and it costs nothing when it is not.
 *
 * `timeoutMs` is a parameter rather than a direct read of `PROMPT_TIMEOUT_MS`
 * because the budget is a policy input, and one with a deliberate one-minute
 * floor: a test cannot lower it through the environment, and the branch it
 * guards — abandoning a run that is still executing — is the one that most
 * needs proving.
 */
export async function followRun(
  state: SessionState,
  run: FollowableRun,
  promptSequence: number,
  input: DispatchInput,
  timeoutMs: number = PROMPT_TIMEOUT_MS,
  cancelAckTimeoutMs: number = CANCEL_ACK_TIMEOUT_MS,
  diagnostics?: CursorRunDiagnostics,
): Promise<void> {
  const terminal = run.wait().then(
    (result) => {
      diagnostics?.terminalSettled("resolved");
      replayRecorder?.action(state.id, "cursor-terminal", { result });
      return result;
    },
    (error) => {
      diagnostics?.terminalSettled("rejected");
      replayRecorder?.action(state.id, "cursor-terminal", { rejection: errorText(error) });
      throw error;
    },
  );
  const streamed: StreamedUsage = {};
  const drained = (async () => {
    try {
      for await (const event of run.stream()) {
        diagnostics?.streamEvent();
        // `onDelta` remains the transcript source. Consuming here primarily
        // keeps a pull-driven stream advancing. Usage is the exception: it also
        // has a first-class SDK message shape, and some local runtimes publish
        // that without a usage-bearing delta.
        // The `system` message is the run's own account of what it is running:
        // the model it resolved and the toolset it was given. Kept in session
        // state so the runtime panel reports what the turn *actually* used
        // rather than what the composer asked for — the two differ whenever
        // Cursor substitutes a model.
        recordStreamSystemMessage(state, event);
        if (input.compaction && summaryMessageFailed(event)) streamed.summaryFailed = true;
        const message = streamMessageUsage(event);
        if (!message) continue;
        streamed.total = sumTurnUsage(streamed.total, message);
        // Kept separately because the two answer different questions: the sum
        // is what the turn spent, the last message is what the context window
        // held when it ended.
        streamed.last = message;
        if (turnStillOwned(state, promptSequence) && streamed.total) {
          applyStreamUsage(state, streamed.total, message);
        }
      }
      diagnostics?.streamSettled("resolved");
    } catch {
      diagnostics?.streamSettled("rejected");
      // A stream failure is reported authoritatively by `wait()` below.
    }
  })();

  try {
    const result = await withTimeout(terminal, timeoutMs);
    await drained;
    if (!turnStillOwned(state, promptSequence)) return;
    finishTurn(state, result, input, streamed);
  } catch (error) {
    // Giving up on the wait is not the same as the run stopping. Failing the
    // turn here clears `cancelTurn` and settles every background child, so a
    // run left alive would keep writing to the workspace while `/activity`
    // answers idle and the user has lost the only control that could stop it.
    //
    // A timeout asks the SDK to cancel, but the SDK's terminal result remains
    // authoritative. Until it arrives the process may still be writing to the
    // workspace, so keep the turn running and keep its cancel handle exposed.
    // Cancellation is given a bounded grace period; if the SDK never produces a
    // terminal result, the turn is failed explicitly rather than held running
    // forever.
    if (error instanceof TurnTimeoutError) {
      // The bridge's own budget stopped this turn: the system, not the user.
      streamed.timedOut = true;
      state.pendingCancelPromptSequence = promptSequence;
      denyApprovals(state);
      void (diagnostics ? diagnostics.cancel(run, "timeout") : run.cancel().catch(() => undefined));
      // A permanent close waits on this completion to know the run has
      // stopped, so for a closed session it must not settle before the SDK's
      // terminal result does: returning early would let the close report
      // success while the run may still be writing. The close answers
      // `pending` meanwhile. (INC-02; see session-close.ts)
      const closedTurnStopped = () =>
        state.closed
          ? terminal.then(
              () => undefined,
              () => undefined,
            )
          : undefined;
      if (!turnStillOwned(state, promptSequence)) return await closedTurnStopped();
      log.warn("turn.timed-out", { sessionId: state.id });
      state.error = error.message;
      sessionChanged(state);
      schedulePersist();

      try {
        const result = await withTimeout(terminal, cancelAckTimeoutMs);
        await drained;
        if (!turnStillOwned(state, promptSequence)) return;
        finishTurn(state, result, input, streamed);
      } catch (terminalError) {
        if (!turnStillOwned(state, promptSequence)) return await closedTurnStopped();
        // The cancellation was requested but the SDK never produced a terminal
        // result. Holding the session "running" forever would wedge the
        // environment, so fail explicitly — and say why — rather than pretend
        // the turn stopped when it provably did not.
        if (terminalError instanceof TurnTimeoutError) {
          failTurn(
            state,
            new Error("The Cursor turn did not stop after cancellation was requested"),
            input,
            undefined,
            streamed,
          );
          return;
        }
        failTurn(state, terminalError, input, undefined, streamed);
      }
      return;
    }
    if (!turnStillOwned(state, promptSequence)) return;
    failTurn(state, error, input, undefined, streamed);
  } finally {
    diagnostics?.close();
  }
}

/** The turn outlived its budget, as opposed to the run reporting a failure. */
export class TurnTimeoutError extends Error {
  override readonly name = "TurnTimeoutError";

  constructor() {
    super("The Cursor turn exceeded its time budget");
  }
}

function finishTurn(
  state: SessionState,
  result: TerminalRunResult,
  input: DispatchInput,
  streamed: StreamedUsage,
): void {
  // Before the sweep below, which reads a boundary still open as abandoned: a
  // cancelled or failed summarize run leaves it to that sweep.
  if (input.compaction && result.status === "finished") {
    applyInteractionUpdate(state, {
      type: "summary-completed",
      summary: result.result ?? "",
      failed: streamed.summaryFailed === true,
    });
  }
  settleBackgroundChildren(state);
  settleAbandonedToolParts(state);
  state.cancelTurn = undefined;
  state.activeRun = undefined;
  state.pendingCancelPromptSequence = undefined;

  if (result.status === "error") {
    failTurn(state, result.error ?? new Error("The Cursor turn failed"), input, result, streamed);
    return;
  }

  endTurnEvidence(state, turnEvidence.get(state), {
    phase:
      result.status === "cancelled"
        ? "cancelled"
        : result.status === "finished"
          ? "succeeded"
          : "unknown",
    terminal: true,
  });
  // A cancelled turn is not an error: the user asked for it, and the partial
  // transcript is the honest record of what ran.
  state.status = "idle";
  state.error = undefined;
  if (result.status === "finished") clearRateLimitAfterSuccess(state);
  if (!input.compaction) backfillTerminalAssistantText(state, result.result);
  recordUsage(state, result, streamed, input);
  recordStructuredOutput(state, result.result, input);
  // A cancelled run nobody here asked to stop was stopped by Cursor.
  if (result.status === "cancelled") {
    appendInterruptionNotice(state, { source: interruptionSource(state, streamed) ?? "provider" });
  }
  journal(state, input.requestId, "completed");
  sessionChanged(state);
  boundTranscript(state);
  schedulePersist();
}

function failTurn(
  state: SessionState,
  error: unknown,
  input: DispatchInput,
  result?: TerminalRunResult,
  streamed: StreamedUsage = {},
): void {
  // Cancelling can reject the run; a turn someone stopped has not failed.
  if (state.turnCancelRequested !== true) {
    log.warn("turn.failed", {
      sessionId: state.id,
      error: formatLogError(error, { message: false }),
    });
  }
  settleBackgroundChildren(state);
  settleAbandonedToolParts(state);
  // Only a terminal result from the SDK says the run itself stopped.
  endTurnEvidence(state, turnEvidence.get(state), {
    phase: "failed",
    terminal: result !== undefined,
  });
  state.cancelTurn = undefined;
  state.activeRun = undefined;
  state.pendingCancelPromptSequence = undefined;
  if (!result) noteAgentContextDropped(state);
  state.status = "error";
  state.error = errorText(result?.error?.message ?? error);
  // The SDK's error class says more than its text: a 429's quota window and,
  // on any error, how long to wait before retrying (`provider-failure.ts`).
  recordTurnFailure(
    state,
    error,
    state.error,
    result?.id ?? input.requestId ?? `turn-${state.promptSequence}`,
  );
  recordUsage(state, result, streamed, input);
  recordStructuredOutput(state, undefined, input);
  // Stopping a run can make it fail rather than cancel; it was still stopped.
  const stoppedBy = interruptionSource(state, streamed);
  if (stoppedBy) appendInterruptionNotice(state, { source: stoppedBy });
  journal(state, input.requestId, "failed");
  sessionChanged(state);
  boundTranscript(state);
  schedulePersist();
}

/**
 * Who asked this turn to stop, when someone here did: the bridge's own budget
 * (`system`), a permanent close (`session`) or the Stop route (`user`).
 * Undefined when nothing here asked, which a cancelled result then reads as
 * the provider stopping the run.
 */
function interruptionSource(
  state: SessionState,
  streamed: StreamedUsage,
): NativeAgentInterruptionSource | undefined {
  if (streamed.timedOut) return "system";
  if (state.closed) return "session";
  if (state.turnCancelRequested === true) return "user";
  return undefined;
}

/**
 * Usage observed on the run's own message stream.
 *
 * The two fields are different quantities and neither substitutes for the
 * other: `total` is what the whole turn spent, `last` is what the context
 * window held when it ended.
 */
interface StreamedUsage {
  total?: TurnUsage;
  last?: TurnUsage;
  /** The run ended normally but its `summary` message reported `error`. */
  summaryFailed?: boolean;
  /** The bridge's turn budget ran out and it cancelled the run. */
  timedOut?: boolean;
}

/** Status of the summarization, not the run: the run can still finish. */
function summaryMessageFailed(event: unknown): boolean {
  return isObject(event) && event.type === "summary" && event.status === "error";
}

function recordUsage(
  state: SessionState,
  result: TerminalRunResult | undefined,
  streamed: StreamedUsage,
  input: DispatchInput,
): void {
  // `RunResult.usage` is the SDK's authoritative cumulative usage for the run.
  // Local runs may omit usage from the `turn-ended` delta while still
  // publishing it here, which used to leave the bridge with no snapshot at
  // all. Prefer the terminal value when it exists, and keep the delta
  // accumulator as the fallback. It is not dead: the pinned `@cursor/sdk`
  // (1.3.1 and 1.4.1 alike) declares `RunResult.usage` optional ("absent when none did"), and a
  // turn failed without a terminal result (`failTurn` after a timeout or a
  // rejected wait) has no `RunResult` at all, only what streamed.
  //
  // A run that did not finish is the exception. Since 1.5.3 its
  // `RunResult.usage` also counts the model calls that completed in the turn
  // it cut short, but an older or partial report can still hold less than the
  // calls this bridge watched complete. What a cancelled or failed run spent
  // is therefore the larger reading in each category: a lower bound, never an
  // estimate.
  const finished = result?.status === "finished";
  const terminal = terminalTurnUsage(result?.usage);
  const turn =
    (finished ? terminal : usageLowerBound(terminal, streamed.total, state.currentRunUsage)) ??
    streamed.total ??
    state.currentRunUsage ??
    state.currentTurnUsage;
  // The occupancy figure, which is a different question from the spend above:
  // `RunResult.usage` sums every model call the run made, so on a run with
  // several calls it is a multiple of anything the window ever held. Only a
  // single call's own snapshot answers "how full is the context", and the last
  // one is the one still standing when the turn ended. The SDK's own
  // per-call reading (`model-call-completed`, 1.4.1) comes first: the stream's
  // usage message is built from `turn-ended`, which 1.4.1 documents as the
  // turn's total.
  const context = state.currentRunModelCalls?.last ?? streamed.last ?? state.currentTurnUsage;
  const elapsed =
    result?.durationMs ?? (state.turnStartedAt ? Date.now() - state.turnStartedAt : undefined);
  const modelId = result?.model?.id ?? state.composer.selectedModelId;
  // `RunResult.model` is the selection the SDK actually sent, with `maxMode`
  // set when its catalogue forced Max mode (1.0.40+). No model means no
  // evidence either way, so the tier stays unreported rather than "standard".
  const pricingTier: NativeAgentPricingTier | undefined = result?.model
    ? result.model.maxMode === true
      ? "premium"
      : "standard"
    : undefined;
  const previous = state.usage;
  const measured = turn !== undefined && Object.keys(turn).length > 0;
  const previousFloor = Math.max(previous?.sessionTokenFloor ?? 0, previous?.sessionTokens ?? 0);
  const sessionTokenFloor = previousFloor + (measured ? turnTokenTotal(turn) : 0);
  if (measured) {
    const turnId = result?.id ?? input.requestId ?? `turn-${state.promptSequence}`;
    const turns = [
      ...(previous?.turns ?? []).filter((entry) => entry.turnId !== turnId),
      {
        turnId,
        ...(turn.inputTokens !== undefined ? { inputTokens: turn.inputTokens } : {}),
        ...(turn.outputTokens !== undefined ? { outputTokens: turn.outputTokens } : {}),
        ...(turn.cacheReadTokens !== undefined ? { cacheReadTokens: turn.cacheReadTokens } : {}),
        ...(turn.cacheWriteTokens !== undefined ? { cacheWriteTokens: turn.cacheWriteTokens } : {}),
        ...(turn.reasoningTokens !== undefined ? { reasoningTokens: turn.reasoningTokens } : {}),
        totalTokens: turnTokenTotal(turn),
        ...(elapsed !== undefined ? { durationMs: elapsed } : {}),
        ...((result?.requestId ?? input.requestId)
          ? { requestId: result?.requestId ?? input.requestId }
          : {}),
        ...(modelId ? { modelId } : {}),
        ...(pricingTier ? { pricingTier } : {}),
      },
    ].slice(-20);
    state.usage = {
      turn,
      // Recorded only when it is genuinely a second reading. A run that
      // reported one snapshot reports the same figures for both, and
      // persisting a duplicate would invite the two to drift apart across a
      // trim.
      ...(context && Object.keys(context).length > 0 && !sameReading(context, turn)
        ? { context }
        : {}),
      ...(modelId ? { modelId } : {}),
      ...(elapsed !== undefined ? { durationMs: elapsed } : {}),
      // Carried forward rather than rebuilt from nothing. These are cumulative
      // account figures, not per-turn ones: dropping them would blank a number
      // the user could already see for as long as the supplemental read below
      // takes to answer, and would leave that read with no baseline to test an
      // eventually consistent total against.
      ...(previous?.sessionTokens !== undefined ? { sessionTokens: previous.sessionTokens } : {}),
      // Durable even before the asynchronous account read settles. A newer turn
      // or a bridge restart must retain the spend that is not in the displayed
      // provider snapshot yet.
      sessionTokenFloor,
      ...(previous?.costUsd !== undefined ? { costUsd: previous.costUsd } : {}),
      turns,
      ...(previous?.account ? { account: previous.account } : {}),
      updatedAt: new Date().toISOString(),
    };
  }
  state.currentTurnUsage = undefined;
  state.currentRunUsage = undefined;
  state.currentTurnOutputTokenEstimate = undefined;
  state.currentRunDeltaUsage = undefined;
  state.currentRunStreamUsage = undefined;
  state.currentRunModelCalls = undefined;
  state.currentRunUsageUpdatedAt = undefined;
  state.currentRunModelId = undefined;
  state.turnStartedAt = undefined;
  // The smallest cumulative total that can already account for this turn.
  // Computed here, once, while both halves are still in hand: the refresh
  // overwrites `sessionTokens` with the new cumulative, so a retry that
  // recomputed this from the session would compare against its own answer.
  scheduleAgentUsageRefresh(state, sessionTokenFloor);
  schedulePlanAccountRefresh();
}

/**
 * Cursor's run result answers what the latest turn spent. `agent.getUsage()`
 * answers the other half of the SDK's usage surface: cumulative billed tokens
 * and the amount actually charged across this durable agent. Keep that account
 * read off the terminal path — a billing response that is slow or eventually
 * consistent must not hold the session busy after the run itself ended.
 */
const AGENT_USAGE_RETRY_DELAYS_MS = [2_000, 10_000] as const;

type AgentUsageRefreshResult = "complete" | "retry" | "stale";

/**
 * Start the account read and follow it through its bounded retries.
 *
 * `delaysMs` and `timeoutMs` are parameters for the same reason `followRun`
 * takes its budget: the retry schedule is a policy input, and a test that had
 * to wait out the real one would spend twelve seconds proving a branch that is
 * pure control flow. Never awaited — the caller is on the turn's terminal path.
 */
export function scheduleAgentUsageRefresh(
  state: SessionState,
  minimumSessionTokens: number,
  delaysMs: readonly number[] = AGENT_USAGE_RETRY_DELAYS_MS,
  timeoutMs: number = CATALOG_TIMEOUT_MS,
  previousCostUsd: number | undefined = state.usage?.costUsd,
): void {
  const agent = state.agent;
  const promptSequence = state.promptSequence;
  if (!agent || !state.usage) return;

  const run = async (retryIndex: number): Promise<void> => {
    const outcome = await refreshAgentUsage(
      state,
      agent,
      promptSequence,
      minimumSessionTokens,
      timeoutMs,
      previousCostUsd,
    );
    if (outcome !== "retry" || retryIndex >= delaysMs.length) return;
    const timer = setTimeout(() => void run(retryIndex + 1), delaysMs[retryIndex]);
    timer.unref();
  };
  // `refreshAgentUsage` never rejects — every failure of the account read is
  // already folded into a "retry" — so this cannot leave an unhandled
  // rejection behind on a path nothing is watching.
  void run(0);
}

/**
 * Merge Cursor's cumulative billed-usage view into the latest turn snapshot.
 *
 * `minimumSessionTokens` is the smallest cumulative total that can already
 * account for the turn that just ended — the previous cumulative plus this
 * turn's spend. It is supplied rather than derived because by the time a retry
 * runs, the snapshot may already hold the answer this check exists to validate.
 *
 * Exported for a focused contract test. Never rejects, and the parser remains
 * structural on purpose: an older vendored runtime can return a partial object,
 * and usage is supplemental information rather than a reason to fail an
 * otherwise complete turn.
 */
export async function refreshAgentUsage(
  state: SessionState,
  agent: Pick<SDKAgent, "getUsage">,
  promptSequence: number,
  minimumSessionTokens: number,
  timeoutMs: number = CATALOG_TIMEOUT_MS,
  previousCostUsd?: number,
): Promise<AgentUsageRefreshResult> {
  if (state.promptSequence !== promptSequence || !state.usage) return "stale";

  const report = await withTimeout(
    Promise.resolve().then(() => agent.getUsage()),
    timeoutMs,
  ).catch(() => undefined);
  if (state.promptSequence !== promptSequence || !state.usage) return "stale";
  if (!isObject(report)) return "retry";

  const totals = isObject(report.usage) ? report.usage : undefined;
  const reportedSessionTokens = nonNegativeNumber(totals?.totalTokens);
  const current = state.usage;
  const durableFloor = Math.max(
    minimumSessionTokens,
    current.sessionTokenFloor ?? 0,
    current.sessionTokens ?? 0,
  );
  // The billed endpoint is eventually consistent too. A cumulative total that
  // cannot yet account for the turn just recorded is an older view of the
  // account, so nothing in that report — its charge included — is usable.
  // A report with no total at all is the partial-object case instead: it says
  // nothing about freshness, so its charge is still worth taking.
  const stale = reportedSessionTokens !== undefined && reportedSessionTokens < durableFloor;
  const sessionTokens = stale ? undefined : reportedSessionTokens;
  const cost = isObject(report.cost) ? report.cost : undefined;
  const chargedCents = stale ? undefined : nonNegativeNumber(cost?.chargedCents);
  if (sessionTokens === undefined && chargedCents === undefined) return "retry";

  const costUsd = chargedCents === undefined ? undefined : chargedCents / 100;
  const nextSessionTokens = sessionTokens ?? current.sessionTokens;
  const nextSessionTokenFloor = Math.max(current.sessionTokenFloor ?? 0, sessionTokens ?? 0);
  const nextCostUsd = costUsd ?? current.costUsd;
  const reportTurns = normalizeAgentUsageRuns(report.runs, current.turns);
  const agentTotal = stale
    ? current.account?.filter((entry) => entry.window === "agent")
    : [
        {
          window: "agent",
          label: "Agent total",
          ...(sessionTokens === undefined ? {} : { tokens: sessionTokens }),
          ...(chargedCents === undefined ? {} : { spendUsd: chargedCents / 100 }),
        },
      ];
  const account = mergeAccountWindows(agentTotal, peekPlanAccountWindows() ?? current.account);
  const publicChanged =
    nextSessionTokens !== current.sessionTokens ||
    nextCostUsd !== current.costUsd ||
    JSON.stringify(reportTurns) !== JSON.stringify(current.turns) ||
    JSON.stringify(account) !== JSON.stringify(current.account);
  const floorChanged = nextSessionTokenFloor !== current.sessionTokenFloor;
  if (publicChanged || floorChanged) {
    state.usage = {
      ...current,
      ...(nextSessionTokens === undefined ? {} : { sessionTokens: nextSessionTokens }),
      sessionTokenFloor: nextSessionTokenFloor,
      ...(nextCostUsd === undefined ? {} : { costUsd: nextCostUsd }),
      ...(reportTurns ? { turns: reportTurns } : {}),
      ...(account ? { account } : {}),
      ...(publicChanged ? { updatedAt: new Date().toISOString() } : {}),
    };
    if (publicChanged) sessionChanged(state);
    schedulePersist();
  }

  // Cursor documents cost as eventually consistent. A token total with no
  // charge is a useful snapshot now, but gets bounded follow-ups so a turn's
  // final charge lands without needing another prompt. A charge carried
  // forward from an earlier turn is not evidence that this turn's has
  // arrived, so it settles early only when the cumulative charge advances from
  // a known baseline.
  // With no baseline, even zero can be a placeholder returned before the first
  // billing event lands. Keep the bounded follow-ups in that case too.
  const costSettled = previousCostUsd !== undefined && costUsd !== previousCostUsd;
  return sessionTokens === undefined || !costSettled ? "retry" : "complete";
}

function normalizeAgentUsageRuns(
  value: unknown,
  previous: NativeAgentTurnUsage[] | undefined,
): NativeAgentTurnUsage[] | undefined {
  if (!Array.isArray(value)) return previous;
  const support = new Map((previous ?? []).map((entry) => [entry.turnId, entry]));
  const turns = value.slice(-20).flatMap((candidate) => {
    if (!isObject(candidate) || !nonBlank(candidate.runId) || !isObject(candidate.usage)) return [];
    const usage = terminalTurnUsage(candidate.usage);
    if (!usage) return [];
    const prior = support.get(candidate.runId);
    const cost = isObject(candidate.cost) ? candidate.cost : undefined;
    const chargedCents = nonNegativeNumber(cost?.chargedCents);
    const rawCostCents = nonNegativeNumber(cost?.rawCostCents);
    return [
      {
        turnId: candidate.runId,
        // Carried forward, never refreshed: this builder rebuilds every entry
        // the agent republishes, so taking the clock here would re-date a
        // turn that ran days ago.
        at: prior?.at ?? new Date().toISOString(),
        ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
        ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
        ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
        ...(usage.cacheWriteTokens !== undefined
          ? { cacheWriteTokens: usage.cacheWriteTokens }
          : {}),
        ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
        totalTokens: turnTokenTotal(usage),
        ...(chargedCents === undefined
          ? {}
          : { costUsd: chargedCents / 100, costSource: CURSOR_COST_SOURCE }),
        ...(rawCostCents === undefined ? {} : { rawCostUsd: rawCostCents / 100 }),
        ...(prior?.durationMs === undefined ? {} : { durationMs: prior.durationMs }),
        ...(prior?.requestId === undefined ? {} : { requestId: prior.requestId }),
        ...(prior?.modelId === undefined ? {} : { modelId: prior.modelId }),
        ...(prior?.pricingTier === undefined ? {} : { pricingTier: prior.pricingTier }),
      },
    ];
  });
  return turns.length > 0 ? turns : previous;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** The categories `totalTokens` summarises, per the SDK's own `toTokenUsage`. */
const USAGE_CATEGORY_KEYS = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
] as const;

const TURN_USAGE_KEYS = [...USAGE_CATEGORY_KEYS, "reasoningTokens", "totalTokens"] as const;

/**
 * Whether two usage readings report the same categories. `totalTokens` is left
 * out: the SDK's per-call reading never carries it and the run result does,
 * so a single-call run would otherwise persist one reading twice.
 */
function sameReading(left: TurnUsage, right: TurnUsage): boolean {
  if (left === right) return true;
  return [...USAGE_CATEGORY_KEYS, "reasoningTokens" as const].every(
    (key) => left[key] === right[key],
  );
}

function terminalTurnUsage(usage: unknown): TurnUsage | undefined {
  if (!isObject(usage)) return undefined;
  const turn: TurnUsage = {};
  for (const key of TURN_USAGE_KEYS) {
    const value = usage[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) turn[key] = value;
  }
  return Object.keys(turn).length > 0 ? turn : undefined;
}

/**
 * Read the run's `system` message into session state.
 *
 * Only the model id and the tool *names* are kept, each bounded: a tool
 * definition carries its full description and JSON schema, which is provider
 * text this bridge has no reason to retain or to put in front of a user.
 */
function recordStreamSystemMessage(state: SessionState, event: unknown): void {
  if (!isObject(event) || event.type !== "system") return;
  const model = nonBlank(event.model) ? event.model : undefined;
  if (model) state.runModelId = model.slice(0, MAX_MODEL_ID_BYTES);
  const tools = Array.isArray(event.tools) ? event.tools : undefined;
  if (!tools) return;
  state.runTools = tools.slice(0, MAX_RUN_TOOL_NAMES).flatMap((tool) => {
    const name = isObject(tool) ? tool.name : tool;
    return nonBlank(name) ? [name.slice(0, 128)] : [];
  });
  // `/status` reports how many (`runtime.commands`).
  stateChanged(state);
}

function streamMessageUsage(message: unknown): TurnUsage | undefined {
  return isObject(message) && message.type === "usage"
    ? terminalTurnUsage(message.usage)
    : undefined;
}

function sumTurnUsage(
  current: TurnUsage | undefined,
  next: TurnUsage | undefined,
): TurnUsage | undefined {
  if (!next) return current;
  if (!current) return next;
  const total: TurnUsage = {};
  for (const key of TURN_USAGE_KEYS) {
    if (key === "totalTokens") continue;
    if (current[key] !== undefined || next[key] !== undefined) {
      total[key] = (current[key] ?? 0) + (next[key] ?? 0);
    }
  }
  // Recomputed rather than added. `terminalTurnUsage` accepts a partial usage
  // object on purpose, so a message that omitted `totalTokens` would otherwise
  // leave the running total covering a different subset of messages than the
  // categories it claims to summarise — and `publicContextUsage` trusts it
  // over those categories.
  const summed = USAGE_CATEGORY_KEYS.filter((key) => total[key] !== undefined);
  if (summed.length > 0) {
    total.totalTokens = summed.reduce((sum, key) => sum + (total[key] ?? 0), 0);
  } else if (current.totalTokens !== undefined || next.totalTokens !== undefined) {
    total.totalTokens = (current.totalTokens ?? 0) + (next.totalTokens ?? 0);
  }
  return total;
}

/**
 * Put the terminal assistant text on the transcript when the live stream
 * never delivered it.
 *
 * Chat turns are built only from `onDelta` `text-delta`s. Cursor's public
 * interaction callback can go silent at the tail of a run — the same gap
 * that leaves MCP cards pending — while `wait()` still returns
 * `RunResult.result`, which the SDK's own accumulator treats as
 * `finalAssistantText()`. Schema turns already read that field; a normal
 * chat turn used to discard it, so a finished run with no streamed prose
 * looked like it never produced a final message.
 *
 * The stream may already hold a prefix, a duplicate, or a different preamble.
 * Skip only when the turn's streamed prose already equals or ends with the
 * terminal string. A strict prefix gets just the missing suffix, on the row
 * that holds the end of the prefix, even when a step boundary or a steer has
 * passed since. Anything else is the final model call's answer, published
 * whole so a narrated turn still keeps `RunResult.result`: on the row being
 * written when that row still ends in prose or reasoning (the same call's tail
 * went missing), otherwise on a row of its own — after a tool call or a step
 * boundary the model was called again, and a row is one model call. A
 * top-level turn-ended also closes the current row: when its final step
 * streamed only reasoning, missing terminal prose opens a separate answer
 * row. Prefix completion still targets its earlier prose row.
 *
 * The comparison is against the whole turn's prose, not one row's: a turn
 * writes a row per model step, and the SDK's final text is the end of the
 * turn's prose, which a run of text-only steps can spread over several rows.
 */
function backfillTerminalAssistantText(state: SessionState, text: string | undefined): void {
  if (!nonBlank(text)) return;
  const terminal = text.trim();
  const { prose: streamed, whole, holder } = streamedTurnProse(state, terminal);
  const streamedTrimmed = streamed.trim();
  if (
    streamedTrimmed === terminal ||
    streamed.endsWith(terminal) ||
    streamedTrimmed.endsWith(terminal)
  ) {
    return;
  }
  // Only the whole prose can be a prefix: a tail longer than the terminal
  // text never is.
  if (holder && whole && streamed.length > 0 && terminal.startsWith(streamed)) {
    completeStreamedProse(state, holder, terminal.slice(streamed.length));
    return;
  }
  if (holder && whole && streamedTrimmed.length > 0 && terminal.startsWith(streamedTrimmed)) {
    completeStreamedProse(state, holder, terminal.slice(streamedTrimmed.length));
    return;
  }
  endStepBeforeAnswer(state);
  applyInteractionUpdate(state, { type: "text-delta", text: terminal });
}

/**
 * The end of the prose this turn streamed, across every row it wrote, and the
 * newest row holding any of it.
 *
 * Read newest row first and only until it holds more than the terminal text
 * past any trailing whitespace: that is all a suffix comparison reads, and a
 * long turn's prose can run to megabytes. `whole` says whether it is the
 * turn's entire prose, which the prefix comparison needs.
 */
function streamedTurnProse(
  state: SessionState,
  terminal: string,
): { prose: string; whole: boolean; holder?: BridgeMessage } {
  let prose = "";
  let holder: BridgeMessage | undefined;
  const start = turnStartIndex(state);
  for (let index = state.messages.length - 1; index >= start; index -= 1) {
    const row = state.messages[index]!;
    if (row.role !== "assistant" || !row.content) continue;
    holder ??= row;
    prose = row.content + prose;
    if (prose.trimEnd().length > terminal.length) return { prose, whole: false, holder };
  }
  return { prose, whole: true, holder };
}

/**
 * Resolve a schema-constrained turn.
 *
 * The final assistant text is the carrier, so this reads whatever the turn
 * actually produced rather than the run's summary field alone — a turn that
 * streamed its JSON and reported no result string is still a valid answer.
 */
function recordStructuredOutput(
  state: SessionState,
  finalText: string | undefined,
  input: DispatchInput,
): void {
  const { schema, requestId } = input;
  if (!schema || !requestId) {
    state.currentTurnOutput = null;
    return;
  }
  const output = (state.currentTurnOutput?.trim() || finalText?.trim()) ?? "";
  state.currentTurnOutput = null;

  if (Buffer.byteLength(output) > MAX_STRUCTURED_RESULT_BYTES) {
    setStructuredResult(state, requestId, {
      ok: false,
      provider: PROVIDER,
      requestId,
      error: { code: "output_too_large", message: "Structured output exceeded the size limit" },
    });
    return;
  }
  const parsed = tryParseStructuredOutputText(output);
  setStructuredResult(
    state,
    requestId,
    parsed === undefined
      ? {
          ok: false,
          provider: PROVIDER,
          requestId,
          error: { code: "invalid_output", message: "The turn did not end with a JSON value" },
        }
      : { ok: true, provider: PROVIDER, requestId, value: parsed },
  );
}

export function journal(
  state: SessionState,
  requestId: string | undefined,
  entryState: PromptJournalEntry["state"],
): void {
  if (!requestId) return;
  setPromptJournal(state, {
    requestId,
    state: entryState,
    acceptedAt: state.promptJournal.get(requestId)?.acceptedAt ?? Date.now(),
  });
}

/**
 * Whether a journal record is evidence the bridge must keep.
 *
 * `prepared`, `accepted` and `ambiguous` records are what stop a retried id
 * from running twice. Settled records (`completed`, `failed`, and local
 * replies) only answer duplicates of work that has already finished, so they
 * are the ones retention may drop.
 */
function protectedJournalEntry(entry: PromptJournalEntry): boolean {
  return (
    !entry.local &&
    entry.state !== "completed" &&
    entry.state !== "failed" &&
    entry.state !== "discarded"
  );
}

/**
 * Whether `requestId` can be journaled without evicting a protected record.
 *
 * Checked before a prompt claims anything. When the journal is full of
 * protected records the prompt is refused instead: forgetting one would let
 * an earlier request whose outcome is unknown run twice.
 */
export function promptJournalHasRoom(state: SessionState, requestId: string): boolean {
  if (state.promptJournal.has(requestId) || state.promptJournal.size < MAX_PROMPT_JOURNAL) {
    return true;
  }
  for (const entry of state.promptJournal.values()) {
    if (!protectedJournalEntry(entry)) return true;
  }
  return false;
}

export function setPromptJournal(state: SessionState, entry: PromptJournalEntry): void {
  state.promptJournal.delete(entry.requestId);
  state.promptJournal.set(entry.requestId, entry);
  if (state.promptJournal.size > MAX_PROMPT_JOURNAL) {
    // Oldest settled records go first. A protected record is never evicted
    // here: admission checks capacity first, and an update to an existing id
    // cannot grow the journal, so the bound can only be exceeded transiently
    // by a transition that settles a record.
    for (const [requestId, retained] of state.promptJournal) {
      if (state.promptJournal.size <= MAX_PROMPT_JOURNAL) break;
      if (requestId === entry.requestId || protectedJournalEntry(retained)) continue;
      state.promptJournal.delete(requestId);
      // A forgotten id would now look never sent, so the journal can no
      // longer prove absence for this session, ever.
      state.promptJournalComplete = false;
    }
  }
  schedulePersist();
}

/**
 * Whether the turn that produced this frame is still the session's live turn.
 *
 * A cancelled or superseded turn can keep emitting for a while: its run object
 * outlives the request that abandoned it. Writing those frames into the
 * transcript would interleave a dead turn's output with the live one's.
 */
function turnStillOwned(state: SessionState, promptSequence: number): boolean {
  // A closed session's late frames are not published anywhere: its close owns
  // the run from here and settles the session itself.
  return state.promptSequence === promptSequence && state.status === "running" && !state.closed;
}

export function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === "string" && error.trim()) return error.trim();
  return "The Cursor turn failed";
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  return boundedWaitOrThrow(work, timeoutMs, () => new TurnTimeoutError());
}
