import type { AutomationEvent } from "@orkestrator/protocol/automation-events";
import type { StorageService } from "../storage/index.js";
import { AutomationEventService, type AutomationEventServiceOptions } from "./service.js";
import type { EventDetails, EventSource, EventTab } from "./types.js";

/** Builds the event service, and answers the scheduler's questions about events. */

/** A mailbox page large enough for every tab of one environment. */
const TABS_PER_ENVIRONMENT = 200;

export interface AutomationEventsRuntime {
  events: AutomationEventService;
  /** What `ScheduledJobRuntime.events` asks for. */
  delivery: {
    resolveTarget(event: AutomationEvent, role: string): Promise<EventTab | null>;
    details(event: AutomationEvent, maxChars: number): Promise<EventDetails | null>;
    tabOpen(environmentId: string, tabId: string): Promise<boolean>;
    environmentCreatedAt(environmentId: string): Promise<string | null>;
    recordCauses(causes: readonly string[], chain: readonly string[]): void;
  };
}

export function createAutomationEvents(
  storage: StorageService,
  sources: readonly EventSource[],
  options: Pick<AutomationEventServiceOptions, "isWriter" | "enabled" | "log">,
): AutomationEventsRuntime {
  const events = new AutomationEventService({
    ...options,
    ledger: storage.automationEventLedger(),
    sources,
  });
  return {
    events,
    delivery: {
      resolveTarget: (event, role) => events.resolveTarget(event, role),
      details: (event, maxChars) => events.details(event, maxChars),
      tabOpen: async (environmentId, tabId) => {
        const { mailboxes } = await storage.listAgentMailboxes({
          environmentId,
          limit: TABS_PER_ENVIRONMENT,
        });
        const mailbox = mailboxes.find((item) => item.tabId === tabId);
        // A finished pipeline worker keeps its address but reads nothing any more.
        const status = mailbox?.pipelineWorker?.status;
        return mailbox !== undefined && (!status || status === "running" || status === "idle");
      },
      environmentCreatedAt: async (environmentId) =>
        (await storage.getEnvironment(environmentId))?.createdAt ?? null,
      recordCauses: (causes, chain) => events.recordCauses(causes, chain),
    },
  };
}
