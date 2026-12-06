import {
  readProviderStatus,
  type AgentSessionProvider,
  type ProviderSessionObservation,
} from "../agent-provider-contract.js";

type PassProvider = Pick<
  AgentSessionProvider,
  "status" | "observeSession" | "settleTurn" | "dispatchStatus"
>;

export type PipelinePassObservation =
  { handled: true } | { handled: false; status: Awaited<ReturnType<typeof readProviderStatus>> };

/**
 * One supervisor pass's two bridge reads of the current session: its pending
 * interactions, then its status (efficiency item 2005, L-1).
 *
 * The status read starts beside the interaction snapshot rather than after
 * it, so an HTTP bridge that reports state revisions answers both with one
 * conditional request: the interaction adapter's side-route gate joins the
 * status read in flight, and an unchanged session reuses the side routes it
 * last read. A bridge without revisions makes the same reads as before.
 *
 * Reading the status first changes nothing a pass decides on.
 * `enforcePendingInteraction` returns false only when it applied nothing to
 * the provider (no request, or one left for a person), so the status it ran
 * beside is the status the pass would have read after it. When it returns
 * true the pass ends there and the status is dropped, its failure included.
 * The status read never outlives the pass that started it.
 */
export async function observePipelinePass(input: {
  provider: PassProvider;
  sessionId: string;
  requestId?: string;
  enforcePendingInteraction: () => Promise<boolean>;
}): Promise<PipelinePassObservation> {
  const { provider, sessionId } = input;
  const observation = startSessionObservation(provider, sessionId);
  if (await input.enforcePendingInteraction()) return { handled: true };
  return {
    handled: false,
    status: await readProviderStatus(provider, sessionId, input.requestId, observation),
  };
}

/**
 * `provider.observeSession(sessionId)` started now, for `readProviderStatus`
 * to await later, so a read of the same session made meanwhile joins it.
 * Its rejection is handled here, so a caller that drops it leaves no
 * unhandled rejection; `readProviderStatus` still sees the failure.
 */
export function startSessionObservation(
  provider: Pick<AgentSessionProvider, "observeSession">,
  sessionId: string,
): Promise<ProviderSessionObservation> | undefined {
  if (!provider.observeSession) return undefined;
  const observation = provider.observeSession(sessionId);
  observation.catch(() => undefined);
  return observation;
}
