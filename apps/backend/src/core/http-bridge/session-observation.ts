import type { NativeAgentContextUsage } from "@orkestrator/protocol/native-agent";
import type { ProviderSessionObservation } from "../agent-provider-contract.js";
import { asRecord } from "../agent-provider-runtime.js";
import type { HttpBridgeAgent } from "./catalog.js";
import { bridgeBackgroundTasks } from "./acp-session-state.js";
import {
  claudeBackgroundObservation,
  claudeReadOnlySandboxObservation,
  claudeTurnActivityFromPayload,
} from "./claude-runtime.js";
import { throwExplainedTurnFailure } from "./transport.js";

/**
 * The observation a bridge's `/session/:id` status body describes. Throws the
 * explained turn failure an `error` body carries, exactly as a status read
 * always has. `contextUsage` is the body's usage already joined with the
 * account's plan usage by the provider.
 */
export function sessionObservationFromSnapshot(
  agent: HttpBridgeAgent,
  body: Record<string, unknown>,
  contextUsage: NativeAgentContextUsage | undefined,
): ProviderSessionObservation {
  const activity = sessionActivityFromSnapshot(agent, body);
  const failure = throwExplainedTurnFailure(agent, body, activity.activity);
  const status =
    body.status === "running" || body.status === "idle" || body.status === "error"
      ? body.status
      : "error";
  return {
    status,
    ...failure,
    // sessionTokens has explicit cumulative semantics. Do not expose an
    // occupancy-only bridge snapshot as review consumption.
    ...(contextUsage?.sessionTokens !== undefined ? { contextUsage } : {}),
    ...(agent === "cursor" &&
    status === "idle" &&
    contextUsage !== undefined &&
    contextUsage.sessionTokens === undefined
      ? { usagePending: true }
      : {}),
    ...claudeBackgroundObservation(body, status),
    ...claudeReadOnlySandboxObservation(body),
    ...activity,
  };
}

/**
 * The tasks and turn activity a `/session/:id` body reports, normalized the
 * way the interactive projection normalizes them, so a workflow view can draw
 * the same cards. Only what the body carries: a body with no task record says
 * nothing about tasks, while an empty record says there are none.
 */
function sessionActivityFromSnapshot(
  agent: HttpBridgeAgent,
  body: Record<string, unknown>,
): Pick<ProviderSessionObservation, "activity"> {
  const turn = claudeTurnActivityFromPayload(body);
  const taskRecord = asRecord(body.backgroundTasks);
  const tasks = taskRecord ? bridgeBackgroundTasks(agent, taskRecord) : undefined;
  const reportsTasks =
    taskRecord && (Boolean(tasks?.length) || Object.keys(taskRecord).length === 0);
  if (!reportsTasks && !turn) return {};
  return {
    activity: {
      ...(reportsTasks ? { backgroundTasks: tasks ?? [] } : {}),
      ...(turn ? { turn } : {}),
    },
  };
}
