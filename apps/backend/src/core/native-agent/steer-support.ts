import type { NativeAgentCapabilities } from "@orkestrator/protocol/native-agent";
import type { NativeAgentRuntimeProvider } from "./service-shared.js";

/** What this exact bridge and session were qualified for. */
export interface SteerSupport {
  steer: boolean;
  interruptAndSend: boolean;
  interruptWaitingSteer: boolean;
}

/** Asked only of a platform that can steer at all. A failed read supports nothing. */
export async function readSteerSupport(
  capabilities: NativeAgentCapabilities,
  provider: Pick<
    NativeAgentRuntimeProvider,
    "steerSupported" | "steerInterruptSupported" | "waitingSteerInterruptSupported"
  >,
  providerSessionId: string,
): Promise<SteerSupport> {
  const { actions } = capabilities;
  const support = { steer: false, interruptAndSend: false, interruptWaitingSteer: false };
  if (!actions?.steer) return support;
  support.steer = (await provider.steerSupported?.(providerSessionId).catch(() => false)) ?? false;
  if (support.steer && actions.interruptAndSend === true) {
    support.interruptAndSend =
      (await provider.steerInterruptSupported?.(providerSessionId).catch(() => false)) ?? false;
  }
  if (support.steer && actions.interruptWaitingSteer === true) {
    support.interruptWaitingSteer =
      (await provider.waitingSteerInterruptSupported?.(providerSessionId).catch(() => false)) ??
      false;
  }
  return support;
}

/** Advertise only the steering this session was qualified for. */
export function withSteerSupport(
  capabilities: NativeAgentCapabilities,
  support: SteerSupport,
): NativeAgentCapabilities {
  const { actions } = capabilities;
  const dropped = (["steer", "interruptAndSend", "interruptWaitingSteer"] as const).filter(
    (action) => actions?.[action] === true && !support[action],
  );
  if (dropped.length === 0) return capabilities;
  return {
    ...capabilities,
    actions: { ...actions, ...Object.fromEntries(dropped.map((action) => [action, false])) },
  };
}
