import { AGENT_INTERACTION_DEFAULT_TIMEOUT_MS } from "@orkestrator/protocol/agent-interactions";

// Preloaded only by the expiry integration test. Keep the bridge's HTTP,
// prompt watchdog and child process on their real clocks.
const setRealTimeout = globalThis.setTimeout;
const clearRealTimeout = globalThis.clearTimeout;
let parked: { handle: ReturnType<typeof setTimeout>; expire: () => void } | undefined;

globalThis.setTimeout = ((
  callback: Parameters<typeof setTimeout>[0],
  delay?: number,
  ...args: unknown[]
) => {
  const handle = setRealTimeout(callback, delay, ...args);
  // InteractionDeadline subtracts a second clock read from its five-minute
  // window. Match the resulting delay even when the process is preempted.
  if (
    typeof callback === "function" &&
    delay !== undefined &&
    delay > AGENT_INTERACTION_DEFAULT_TIMEOUT_MS / 2 &&
    delay <= AGENT_INTERACTION_DEFAULT_TIMEOUT_MS
  ) {
    if (parked) throw new Error("More than one candidate elicitation timer");
    parked = { handle, expire: () => callback(...args) };
  }
  return handle;
}) as typeof setTimeout;

globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
  if (parked && parked.handle === handle) parked = undefined;
  clearRealTimeout(handle);
}) as typeof clearTimeout;

process.on("message", (message) => {
  if (message !== "expire-elicitation") return;
  const timer = parked;
  if (!timer) throw new Error("The elicitation deadline was not armed");
  parked = undefined;
  clearRealTimeout(timer.handle);
  timer.expire();
});
