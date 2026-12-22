/**
 * Starts container environments again after an update replaced the worker.
 * The private engine gives them no restart policy, and a runtime behind an
 * egress gateway needs the backend's start order, so the backend does it.
 */
const CONCURRENT_STARTS = 2;
const START_TIMEOUT_MS = 10 * 60 * 1000;

/** The IDs that did not start. Never throws and never returns an answer's text. */
export async function startEnvironments(
  ids: readonly string[],
  options: { gateway: string; token: string; timeoutMs?: number },
): Promise<string[]> {
  const invoke = async (command: string, environmentId: string): Promise<boolean> => {
    try {
      const response = await fetch(new URL("invoke", options.gateway), {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ command, args: { environmentId } }),
        redirect: "error",
        signal: AbortSignal.timeout(options.timeoutMs ?? START_TIMEOUT_MS),
      });
      await response.body?.cancel();
      return response.ok;
    } catch {
      return false;
    }
  };
  const pending = [...ids];
  const failed: string[] = [];
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENT_STARTS, pending.length) }, async () => {
      for (let id = pending.shift(); id !== undefined; id = pending.shift()) {
        // The record still says "running" from before the engine stopped.
        // Settle it first, so the start begins a new runtime generation.
        await invoke("sync_environment_status", id);
        if (!(await invoke("start_environment", id))) failed.push(id);
      }
    }),
  );
  return failed;
}
