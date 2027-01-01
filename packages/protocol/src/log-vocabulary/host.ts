import { defineLogAreas, THROTTLE_LOG_EVENTS } from "./define.js";

export const HOST_LOG_AREAS = defineLogAreas({
  host: {
    description: "The host machine: its executables, load, suspends and maintenance.",
    events: {
      "path.discovered":
        "Executable discovery finished. Counts and booleans only: PATH entries can hold private directory names.",
      "tool.available": "A host tool's availability was read.",
      "tool.missing": "A host tool was not found.",
      "maintenance.listener-failed": "A host maintenance listener threw; the others still run.",
      "toolchain.switched":
        "An install or repair added tools and the running backend now uses the new set (tools: how many it has).",
      "toolchain.switch-refused":
        "An installed set lacks tools the running backend has (lacking: their names, or all), so the backend keeps its own set until a restart.",
      "toolchain.optional-failed":
        "A support tool (tool) could not be installed and was left out of the new set; the agent tools were installed without it.",
      "toolchain.auto-started":
        "An enabled provider has no tool here, so the backend started to install it (tools: their names; attempt: 1 for the first).",
      "toolchain.auto-retry":
        "An automatic tool install failed and is tried again after delayMs (attempt: how many were made).",
      "toolchain.auto-stopped":
        "An automatic tool install is not tried again (tools, attempts, error). Settings offers Install; a changed list of enabled providers or a restart starts afresh.",
      "toolchain.auto-check-failed":
        "The enabled providers could not be compared with the installed tools. They are compared again after delayMs, or without it at the next settings change.",
      "toolchain.follow-up-failed":
        "The installed tools are in use, but refreshing what was read while one was missing failed.",
      "suspend.reconcile-failed": "Reconciling due work after a host suspension failed.",
      "load.sample-failed": "Sampling machine load failed; the next sample retries.",
      "load.history-restored":
        "Machine-load history was restored from its stored document at start (bucket count and the longest window's covered seconds).",
      "load.history-fresh":
        "Machine-load history started empty: reason missing (info) or unreadable, malformed, newer-version or too-large (warn); an unusable document is replaced at the next write.",
      "load.history-save-failed":
        "Writing machine-load history failed; the next 15-minute period or the shutdown write retries.",
      "usage.source-stalled":
        "A usage source (scope: disk or gpu-sysfs) did not answer in time; its figure is missing from the sample until it does.",
      ...THROTTLE_LOG_EVENTS,
    },
  },
});
