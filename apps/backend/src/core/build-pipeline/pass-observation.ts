import {
  readProviderStatus,
  type AgentSessionProvider,
  type ProviderSessionObservation,
} from "../agent-provider-contract.js";

type PassProvider = Pick<
  AgentSessionProvider,
  "status" | "observeSession" | "settleTurn" | "dispatchStatus" | "canJoinInteractionObservation"
>;

export type PipelinePassObservation =
  { handled: true } | { handled: false; status: Awaited<ReturnType<typeof readProviderStatus>> };

/**
 * One supervisor pass's two bridge reads of the current session: its pending
 * interactions, then its status (efficiency item 2005, L-1).
 *
 * An HTTP bridge that has reported state revisions starts its status read
 * beside the interaction snapshot, so it can answer both with one
 * conditional request when the interaction adapter's gate can join the
 * status read in time. The side routes are read directly when revision
 * support is unknown or the gate cannot obtain a revision in time. Other
 * providers read status after enforcement, if the pass still needs it.
 *
 * Reading the status first changes nothing a pass decides on.
 * `enforcePendingInteraction` returns false only when it applied nothing to
 * the provider (no request, or one left for a person), so the status it ran
 * beside is the status the pass would have read after it. When it returns
 * true the pass ends there. An outstanding status read can settle in the
 * background and its failure is handled by startSessionObservation.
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
 * An unattended session's poll: answer what it is parked on, then read its
 * status (efficiency item 2011, carrying 2005's L-1 to sequential reviewer
 * polls and the consolidation pass).
 *
 * The status read starts beside the interaction snapshot, so a bridge that
 * reports state revisions answers both with one conditional request and an
 * unchanged session reads no side route. A poll that answered something
 * reads the status again, after the answers, because the earlier read may
 * predate them; it supersedes that read even while it is pending. A bridge
 * that has not reported revisions, or a provider without `observeSession`,
 * keeps its full status read after the answers, as before.
 */
export async function observeUnattendedSession(input: {
  provider: PassProvider;
  sessionId: string;
  requestId?: string;
  /** Resolves to how many requests it answered. */
  answerInteractions: () => Promise<number>;
}): Promise<Awaited<ReturnType<typeof readProviderStatus>>> {
  const { provider, sessionId } = input;
  const started = startSessionObservation(provider, sessionId);
  const answered = await input.answerInteractions();
  const current =
    answered > 0 && started ? provider.observeSession?.(sessionId, { fresh: true }) : started;
  return readProviderStatus(provider, sessionId, input.requestId, current);
}

/**
 * `provider.observeSession(sessionId)` started now, for `readProviderStatus`
 * to await later, so a read of the same session made meanwhile joins it.
 * Its rejection is handled here, so a caller that drops it leaves no
 * unhandled rejection; `readProviderStatus` still sees the failure.
 */
export function startSessionObservation(
  provider: Pick<PassProvider, "observeSession" | "canJoinInteractionObservation">,
  sessionId: string,
): Promise<ProviderSessionObservation> | undefined {
  if (!provider.canJoinInteractionObservation?.()) return undefined;
  const observation = provider.observeSession?.(sessionId);
  observation?.catch(() => undefined);
  return observation;
}
