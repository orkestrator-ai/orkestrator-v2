import { defineLogAreas } from "./define.js";

export const SCHEDULER_LOG_AREAS = defineLogAreas({
  scheduler: {
    description: "Scheduled jobs and the backend-owned timing that fires them.",
    events: {
      "tick.failed": "A scheduler tick failed; the next tick retries.",
      "job.claim-failed": "A due job could not be claimed.",
      "job.remove-failed": "An old finished job could not be removed.",
      "job.refresh-failed":
        "An automation could not take in what its event sources reported; the next sweep retries.",
      "fire.heartbeat-failed": "A running fire's heartbeat could not be recorded.",
      "fire.outcome-record-failed": "A finished fire's outcome could not be recorded.",
      "notice.delivery-failed":
        "An automation's notice could not be mailed to the agent that made it; it is shown in the alerts pane instead.",
      "events.source-failed":
        "An event source could not be read in this sweep. Automations that use it say so.",
      "events.sweep-failed": "A sweep over the event sources failed as a whole; the next retries.",
    },
  },
});
