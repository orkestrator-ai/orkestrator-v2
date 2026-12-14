import { defineLogAreas } from "./define.js";

export const FEATURE_LOG_AREAS = defineLogAreas({
  feature: {
    description: "Pipeline environments started from a feature, and feature planning.",
    events: {
      "debug-build.launched":
        "The debug button's pipeline environment was launched. Ids and counts only: no ticket text, transcript or screenshot.",
      "naming.fallback":
        "Automatic naming failed, so a local fallback name is used. Error kind only: the description stays out.",
      "planning.legacy-adopt-failed": "Legacy planning conversations could not be adopted.",
      "planning.tick-retrying":
        "A planning tick failed on a transient error; the next tick retries.",
      "planning.checkout-busy":
        "A planning turn waits to dispatch: the project checkout is changing, or is behind while a turn runs. Ids only.",
      "planning.turn-expired":
        "A planning turn passed its reply deadline and was asked to stop; the record fails once the provider confirms it stopped. Ids and activity only.",
    },
  },
});
