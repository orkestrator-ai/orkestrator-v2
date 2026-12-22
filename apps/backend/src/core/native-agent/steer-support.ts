import type { NativeAgentCapabilities } from "@orkestrator/protocol/native-agent";
import type { NativeAgentRuntimeProvider } from "./service-shared.js";

/** What this exact bridge and session were qualified for. */
export interface SteerSupport {
  steer: boolean;
  interruptAndSend: boolean;
}

/** Asked only of a platform that can steer at all. A failed read supports nothing. */
export async function readSteerSupport(
  capabilities: NativeAgentCapabilities,
  provider: Pick<NativeAgentRuntimeProvider, "steerSupported" | "steerInterruptSupported">,
  providerSessionId: string,
): Promise<SteerSupport> {
  if (!capabilities.actions?.steer) return { steer: false, interruptAndSend: false };
  const steer = (await provider.steerSupported?.(providerSessionId).catch(() => false)) ?? false;
  const interruptAndSend =
    steer && capabilities.actions.interruptAndSend === true
      ? ((await provider.steerInterruptSupported?.(providerSessionId).catch(() => false)) ?? false)
      : false;
  return { steer, interruptAndSend };
}

/** Advertise only the steering this session was qualified for. */
export function withSteerSupport(
  capabilities: NativeAgentCapabilities,
  support: SteerSupport,
): NativeAgentCapabilities {
  const { actions } = capabilities;
  const dropSteer = actions?.steer === true && !support.steer;
  const dropInterrupt = actions?.interruptAndSend === true && !support.interruptAndSend;
  if (!dropSteer && !dropInterrupt) return capabilities;
  return {
    ...capabilities,
    actions: {
      ...actions,
      ...(dropSteer ? { steer: false } : {}),
      ...(dropInterrupt ? { interruptAndSend: false } : {}),
    },
  };
}
