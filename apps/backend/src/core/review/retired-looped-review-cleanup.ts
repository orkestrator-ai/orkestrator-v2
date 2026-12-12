import { environmentCleanupLedger } from "../environments/index.js";
import { createBuildPipelineProvider } from "../build-pipeline/provider.js";
import type { PlanUsageState } from "../plan-usage/index.js";
import {
  RETIRED_REVIEW_ENVIRONMENT_GONE,
  type RetirementSchedule,
  type StorageService,
} from "../storage/index.js";

/** The first retry of a stuck entry waits this long; each later one twice as long. */
export const RETIRED_REVIEW_RETRY_BASE_MS = 60_000;
/** The longest wait between two tries of one stuck entry. */
export const RETIRED_REVIEW_RETRY_MAX_MS = 60 * 60_000;

/**
 * Per-entry backoff for the retired looped-review queue. A stuck entry was
 * retried by every maintenance pass (60 s), each time starting its bridge and
 * logging a line, forever. Now its wait doubles up to an hour, and its log
 * line is written on the 1st, 2nd, 4th, 8th… failed attempt.
 */
export class RetiredReviewBackoff implements RetirementSchedule {
  private readonly entries = new Map<string, { attempts: number; nextAt: number }>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly baseMs = RETIRED_REVIEW_RETRY_BASE_MS,
    private readonly maxMs = RETIRED_REVIEW_RETRY_MAX_MS,
  ) {}

  retain(keys: ReadonlySet<string>): void {
    for (const key of Array.from(this.entries.keys())) {
      if (!keys.has(key)) this.entries.delete(key);
    }
  }

  due(key: string): boolean {
    const entry = this.entries.get(key);
    return !entry || this.now() >= entry.nextAt;
  }

  retry(key: string): boolean {
    const attempts = (this.entries.get(key)?.attempts ?? 0) + 1;
    const delay = Math.min(this.maxMs, this.baseMs * 2 ** (attempts - 1));
    this.entries.set(key, { attempts, nextAt: this.now() + delay });
    return (attempts & (attempts - 1)) === 0;
  }

  settled(key: string): void {
    this.entries.delete(key);
  }

  /** Entries waiting for their next try, for tests and diagnostics. */
  get size(): number {
    return this.entries.size;
  }
}

/** Reconnect to the surviving runtime, without creating or dispatching a turn. */
export async function cleanupRetiredLoopedReviews(
  storage: Pick<StorageService, "getDataDir" | "getEnvironment" | "reconcileRetiredLoopedReviews">,
  invoke: <T>(command: string, args: Record<string, unknown>) => Promise<T>,
  planUsage?: PlanUsageState,
  schedule?: RetirementSchedule,
): Promise<void> {
  await storage.reconcileRetiredLoopedReviews(async (target) => {
    const environment = await storage.getEnvironment(target.environmentId, { unreadable: "throw" });
    if (!environment) {
      const cleanup = await environmentCleanupLedger(storage.getDataDir()).get(
        target.environmentId,
        {
          unreadable: "throw",
        },
      );
      if (cleanup?.pending.includes("container"))
        throw new Error("Review container removal is pending");
      return RETIRED_REVIEW_ENVIRONMENT_GONE;
    }
    const local = environment.environmentType === "local";
    // A stopped container is not proof its turn ended: retain the identity.
    if (!local && !environment.containerId) throw new Error("Review container is unavailable");
    const connection = await invoke<{ port?: number; hostPort?: number; authToken?: string }>(
      local ? `start_local_${target.agent}_server_cmd` : `start_${target.agent}_server`,
      local ? { environmentId: environment.id } : { containerId: environment.containerId },
    );
    const port = local ? connection.port : connection.hostPort;
    if (!connection.authToken || !port) throw new Error("Review bridge is unavailable");
    return createBuildPipelineProvider(
      {
        agent: target.agent,
        baseUrl: `http://127.0.0.1:${port}`,
        authToken: connection.authToken,
        ...(local ? { placement: "host" as const, directory: environment.worktreePath } : {}),
      },
      { planUsage },
    );
  }, schedule);
}
