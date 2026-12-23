import {
  parseNativeAgentSteerRejection,
  type NativeAgentSessionActionOutcome,
} from "@orkestrator/protocol/native-agent";
import {
  PromptRejectedError,
  type BridgeConnection,
  type ProviderNativeAgentSessionAction,
  type ProviderSteerDispatchStatus,
} from "../agent-provider-contract.js";
import { asRecord } from "../agent-provider-runtime.js";
import type { HttpBridgeAgent } from "./catalog.js";
import { assertOkWithErrorDetail, boundedJson, bridgeFetch } from "./transport.js";

export interface BridgeSteerTarget {
  agent: HttpBridgeAgent;
  connection: BridgeConnection;
  fetchImpl: typeof fetch;
  sessionId: string;
}

const sessionPath = ({ sessionId }: BridgeSteerTarget) =>
  `/session/${encodeURIComponent(sessionId)}`;

/** What became of a steer, from the bridge's own journal. */
export async function readBridgeSteerStatus(
  target: BridgeSteerTarget,
  requestId: string,
  expectedRunId?: string,
): Promise<ProviderSteerDispatchStatus> {
  const response = await bridgeFetch(
    target.connection,
    `${sessionPath(target)}/steer/dispatch` +
      `?requestId=${encodeURIComponent(requestId)}` +
      (expectedRunId ? `&expectedRunId=${encodeURIComponent(expectedRunId)}` : ""),
    {},
    target.fetchImpl,
  );
  if (!response.ok) return "unknown";
  const body = asRecord(
    await boundedJson(response, `${target.agent} steer status`).catch(() => null),
  );
  // Claude also says whether the agent has read it. Its `unknown` means the
  // bridge that sent it is gone and nothing shows the agent ever got it.
  if (body?.reading === "read") return "dispatched";
  if (body?.reading === "waiting") return "waiting";
  if (body?.reading === "unread" || body?.dispatch === "absent") return "absent";
  if (body?.dispatch === "dispatched" && body.reading === undefined) return "dispatched";
  return "unknown";
}

type SteerAction = Extract<ProviderNativeAgentSessionAction, { kind: "steer" }>;

/**
 * Hand a steer to the bridge. `onMissing` hears that the bridge no longer
 * knows the session.
 */
export async function sendBridgeSteer(
  target: BridgeSteerTarget,
  action: SteerAction,
  onMissing: () => void,
): Promise<NativeAgentSessionActionOutcome> {
  const { agent } = target;
  const { requestId } = action;
  let response: Response;
  try {
    response = await bridgeFetch(
      target.connection,
      `${sessionPath(target)}/steer`,
      {
        method: "POST",
        body: JSON.stringify({
          input: action.text,
          requestId,
          [agent === "codex" ? "expectedTurnId" : "expectedRunId"]: action.expectedRunId,
          ...(action.interrupt ? { interrupt: true } : {}),
        }),
      },
      target.fetchImpl,
    );
  } catch {
    return { outcome: "unknown", requestId };
  }
  if (agent !== "codex" && response.status === 404) {
    onMissing();
    throw new PromptRejectedError(`${agent} session was not found`);
  }
  const payload = asRecord(await boundedJson(response, `${agent} steer`).catch(() => ({})));
  // Only the exact 429 refusal contract for this request id proves "not
  // sent". A generic 429/5xx or a malformed refusal stays ambiguous.
  const rejection =
    agent === "codex"
      ? undefined
      : parseNativeAgentSteerRejection(response.status, payload, requestId);
  if (rejection) return rejection;
  if (payload?.outcome === "unknown" || (agent !== "codex" && payload?.outcome === "rejected")) {
    return { outcome: "unknown", requestId };
  }
  if (payload?.outcome === "idle") return { outcome: "idle" };
  if (agent === "codex" ? response.status === 409 : payload?.outcome === "mismatch")
    return { outcome: "mismatch" };
  await assertOkWithErrorDetail(response, `${agent === "codex" ? "Codex" : agent} steer`);
  // The turn can end between the hand-over and this answer. Accepted and then
  // withdrawn unread is a missed turn; accepted and unaccounted for is not a
  // delivery anyone may report.
  if (payload?.reading === "unread") return { outcome: "idle" };
  if (payload?.reading === "unknown") return { outcome: "unknown", requestId };
  return {
    outcome: "applied",
    ...(payload?.reading === "waiting" ? { reading: "waiting" as const } : {}),
    ...(action.interrupt && payload?.interrupted === true ? { interrupted: true as const } : {}),
  };
}

/**
 * Ask the bridge to stop the running step for a steer it already holds. A
 * reply that is lost or makes no sense is `unknown`: the steer is still on the
 * waiting list, and what became of it is read from there.
 */
export async function interruptBridgeWaitingSteer(
  target: BridgeSteerTarget,
  requestId: string,
  expectedRunId: string,
): Promise<NativeAgentSessionActionOutcome> {
  let payload: Record<string, unknown> | null;
  try {
    const response = await bridgeFetch(
      target.connection,
      `${sessionPath(target)}/steer/interrupt`,
      { method: "POST", body: JSON.stringify({ requestId, expectedRunId }) },
      target.fetchImpl,
    );
    payload = response.ok
      ? asRecord(await boundedJson(response, `${target.agent} steer interrupt`))
      : null;
  } catch {
    payload = null;
  }
  switch (payload?.outcome) {
    case "applied":
      // Without a reading, `applied` tells the user that the agent read it.
      if (payload.reading !== "read" && payload.reading !== "waiting") {
        return { outcome: "unknown", requestId };
      }
      return {
        outcome: "applied",
        requestId,
        ...(payload.reading === "waiting" ? { reading: "waiting" as const } : {}),
        ...(payload.interrupted === true ? { interrupted: true as const } : {}),
      };
    case "idle":
    case "mismatch":
      return { outcome: payload.outcome, requestId };
    default:
      return { outcome: "unknown", requestId };
  }
}
