import { replayRecorder } from "./replay-recorder.js";
import { recordClaudePermissionDecision } from "./change-evidence.js";
import { handleTurnMessage } from "./session-manager-prompt-handlers/dispatch.js";
import { settleSupersededResult } from "./session-manager-prompt-handlers/result.js";
import { planToolRefusal, turnCanUseTool } from "./session-manager-prompt-can-use-tool.js";
import {
  applyCommandChanges,
  recordBackgroundTaskHook,
  recordInterruptHook,
  recordPostCompact,
  recordPreCompact,
  turnHook,
} from "./session-manager-prompt-hooks.js";
import {
  pushSteerInput,
  releaseSteerInput,
  replaceSteerInput,
  reserveInterruptingSteer,
  stopWaitingForContinuation,
} from "./session-manager-prompt-turn-lifecycle.js";
import type { TurnState } from "./session-manager-prompt-turn.js";
import { drainClaudeRuntime, type ClaudeRuntimeTurn } from "./session-manager-runtime.js";

/** Stop waiting for a steer that was not sent, and end a turn that waited only for it. */
function releaseUnsentSteer(turn: TurnState, uuid: string): void {
  releaseSteerInput(turn, uuid);
  // Outside the frame consumer, so a failure ends the process from here, as a
  // frame handler's would (`consumeClaudeRuntime`).
  settleSupersededResult(turn)?.catch((error: unknown) => {
    turn.rejectTurnEnded(error);
    if (turn.runtime?.state === "open") drainClaudeRuntime(turn.runtime);
  });
}

/** This turn as its runtime sees it: the boundary the runtime calls into. */
export function createClaudeRuntimeTurn(turn: TurnState): ClaudeRuntimeTurn {
  replayRecorder?.prompt(turn.sessionId);
  return {
    handleMessage: (message) => handleTurnMessage(turn, message),
    pushSteerInput: (message) => pushSteerInput(turn, message),
    reserveSteerInput: (uuid) => reserveInterruptingSteer(turn, uuid),
    replaceSteerInput: (withdrawn, next) => replaceSteerInput(turn, withdrawn, next),
    releaseSteerInput: (uuid) => releaseUnsentSteer(turn, uuid),
    canUseTool: async (toolName, input, permissionContext) => {
      // The SDK hides the CLI's permission request behind this callback;
      // recorded in the request's own wire shape for the replay suite.
      replayRecorder?.frame(turn.sessionId, {
        type: "control_request",
        request_id: permissionContext?.requestId,
        request: {
          subtype: "can_use_tool",
          tool_name: toolName,
          tool_use_id: permissionContext?.toolUseID,
          input,
        },
      });
      const decision = await turnCanUseTool(turn, toolName, input, permissionContext);
      // A refusal here has no `permission_denied` frame of its own.
      if (decision) {
        recordClaudePermissionDecision(
          turn.sessionId,
          permissionContext?.toolUseID,
          toolName,
          input,
          decision.behavior,
        );
      }
      return decision;
    },
    recordBackgroundTaskHook: turnHook(turn, recordBackgroundTaskHook),
    recordPreCompact: turnHook(turn, recordPreCompact),
    recordPostCompact: turnHook(turn, recordPostCompact),
    recordInterrupt: turnHook(turn, recordInterruptHook),
    planToolRefusal: (name) => planToolRefusal(turn, name),
    workflowResultTurn: () => turn.options?.workflowResultTurn,
    applyCommandChanges: (toolUseId, change) => applyCommandChanges(turn, toolUseId, change),
    supersede: () => {
      // The newer turn owns the root conversation, its continuations and the
      // input from here; this turn only draws the rows of tools it started.
      turn.superseded = true;
      stopWaitingForContinuation(turn);
      turn.resolveTurnEnded();
    },
    runtimeEnded: (failure) => {
      // An owed continuation dies with the process.
      stopWaitingForContinuation(turn);
      if (failure) turn.rejectTurnEnded(failure.error);
      else turn.resolveTurnEnded();
    },
    isAwaitingContinuation: () => turn.awaitingContinuation,
    inheritContinuation: () => {
      turn.inheritedContinuation = true;
    },
  };
}
