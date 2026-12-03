import type { NativeAgentRuntimeSummary } from "@orkestrator/protocol/native-agent";
import { asRecord, normalizeProviderRateLimits } from "../agent-provider-runtime.js";
import { acpCapabilityLimitsField, bridgeBackgroundTasks } from "./acp-session-state.js";
import type { HttpBridgeAgent } from "./catalog.js";
import { snapshotNotices } from "./runtime-health.js";
import { bridgeSessionErrorFields } from "./transport.js";

export function bridgeStatusFields(
  agent: HttpBridgeAgent,
  payload: Record<string, unknown>,
  transcript?: { sameTurn: boolean; error: unknown },
) {
  const reportedKinds = asRecord(asRecord(payload.capabilities)?.interactions)?.kinds;
  const backgroundTasks = bridgeBackgroundTasks(agent, payload.backgroundTasks);
  const rateLimits = normalizeProviderRateLimits(payload.rateLimits);
  // ACP's transcript can be newer or older than status. Keep the transcript's
  // error in that case and avoid attaching another turn's failure descriptor.
  const failure = transcript
    ? bridgeSessionErrorFields({
        ...(transcript.sameTurn ? payload : {}),
        error: transcript.error,
      })
    : bridgeSessionErrorFields(payload);
  return {
    ...(Array.isArray(reportedKinds)
      ? {
          interactionKinds: reportedKinds.filter(
            (kind): kind is string => typeof kind === "string",
          ),
        }
      : {}),
    ...acpCapabilityLimitsField(agent, payload),
    ...(backgroundTasks ? { backgroundTasks } : {}),
    ...(rateLimits.length > 0 ? { rateLimits } : {}),
    ...failure,
  };
}

export function bridgeTranscriptNotices(
  transcript: { omittedByTransport: boolean },
  runtime?: NativeAgentRuntimeSummary,
) {
  const notices = snapshotNotices({
    transcriptTruncated: transcript.omittedByTransport,
    ...(runtime ? { runtime } : {}),
  });
  return notices.length > 0 ? { notices } : {};
}
