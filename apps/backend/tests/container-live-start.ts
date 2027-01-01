import { prepareEgressGatewayForStart, stopRuntimeContainer } from "../src/core/egress-gateway";
import { startDockerContainer } from "../src/core/containers/start";
import { networkOwnerContainer } from "../src/core/containers/network-owner";
import { runCommand } from "../src/core/shell";

/**
 * Brings up a runtime's egress gateway. The product's message gives one reason
 * for several failed checks, and the suite removes the gateway afterwards, so
 * a refused start is rethrown with the end of the gateway's log, whose
 * `ERROR:` line names the check that failed.
 */
export async function prepareGateway(
  containerId: string,
  options?: Parameters<typeof prepareEgressGatewayForStart>[1],
): ReturnType<typeof prepareEgressGatewayForStart> {
  try {
    return await prepareEgressGatewayForStart(containerId, options);
  } catch (error) {
    const log = await networkOwnerContainer(containerId)
      .then((gateway) =>
        runCommand("docker", ["logs", "--tail", "40", gateway], { timeoutMs: 10_000 }),
      )
      .then(({ stdout, stderr }) => `${stdout}\n${stderr}`.trim())
      .catch(() => "(could not be read)");
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${message}\nThe egress gateway's log:\n${log}`, { cause: error });
  }
}

/**
 * Starts a runtime the way the backend's start path does: a restricted
 * runtime's egress gateway first, and the runtime once the gateway's firewall
 * applied. Docker refuses a runtime whose gateway is not running, so a live
 * test never starts one with a bare `docker start`. Workloads also use the
 * production automatic-port collision recovery, as gateways already do.
 */
export async function startRuntime(containerId: string): Promise<void> {
  await prepareGateway(containerId);
  await startDockerContainer(containerId);
}

/** Stops a runtime and then its gateway, and starts both again in order. */
export async function restartRuntime(containerId: string): Promise<void> {
  await stopRuntimeContainer(containerId);
  await startRuntime(containerId);
}
