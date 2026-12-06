import type { StartEnvironmentOptions } from "@/hooks/useEnvironments";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("web.environment");

type StartEnvironment = (
  environmentId: string,
  initialPrompt?: string,
  options?: StartEnvironmentOptions,
) => Promise<unknown>;

/**
 * Start accepted work without treating a renderer transport failure as an
 * authoritative admission refusal. Apart from the create dialog so the
 * sidebar can call it without loading the dialog (plan item 2003).
 */
export function startEnvironmentInBackground(
  startEnvironment: StartEnvironment,
  environmentId: string,
  initialPrompt?: string,
): void {
  void startEnvironment(environmentId, initialPrompt, {
    background: true,
    silent: true,
  }).catch((startError) => {
    // The backend detaches accepted background work before replying. A
    // rejected renderer request can therefore mean the response was lost, not
    // that admission failed. Durable lifecycle failure and deletion paths
    // retire the bounded handoff marker authoritatively.
    log.error("auto-start.failed", { environmentId, error: formatLogError(startError) });
  });
}
