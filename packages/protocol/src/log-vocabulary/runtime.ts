import { defineLogAreas, ESSENTIAL_ERROR_FIELDS, THROTTLE_LOG_EVENTS } from "./define.js";

export const RUNTIME_LOG_AREAS = defineLogAreas({
  "event-loop": {
    description:
      "This process's event loop. A stall of 10 seconds or more is written at error, so no level hides it.",
    events: {
      stalled: {
        description:
          "A timer fired late, so every request in that window waited. In the backend the line also names what ran: `storageMs` and the `storage*` fields describe the slow SQLite calls in the window (`operation.slow` in `storage`), `storageCalls` and `storageCallMs` every SQLite call that ended in it, slow or not (`storageMainCallMs` and `storageLedgerCallMs` per database; `storageWrites` those that committed a change; `storageTopCaller` and `storageCallers` whose they were, by store, lease or table family), `commandsInFlight` and `commands` the commands running, `blockingCommand` one whose synchronous part overlapped it, and `jobsInWindow` and `jobs` the recurring jobs that ran around it. `cpuMs` is the CPU time the process used in the window: near `lagMs` its own thread was busy, far below it the thread waited. Time the host slept is not in `lagMs` (see `host-suspended`); `hostSuspendedMs` says how much was taken out of a stall that remained.",
        essential: true,
        minLevel: "error",
        fields: {
          lagMs: "number",
          intervalMs: "number",
          cpuMs: "number",
          hostSuspendedMs: "number",
          storageMs: "number",
          storageDatabase: "label",
          storageOp: "label",
          storageTable: "label",
          storageLongestMs: "number",
          storageBusy: "boolean",
          storageCalls: "number",
          storageCallMs: "number",
          storageMainCallMs: "number",
          storageLedgerCallMs: "number",
          storageWrites: "number",
          storageTopCallerCalls: "number",
          storageTopCallerMs: "number",
          storageTopCallerWrites: "number",
          commandsInFlight: "number",
          blockingCommandMs: "number",
          jobsInWindow: "number",
        },
      },
      "host-suspended": {
        description:
          "A timer fired late because the machine slept (its CPU time counters stopped, or the process was told of the sleep through `announcedSleepMs`), not because this process was held, so it is not a stall. `suspendedMs` is the sleep, `lagMs` the whole lateness, `announcedMs` the part the OS announced (absent when only the counters found it) and `suppressed` the suspensions not written since the last line.",
        essential: true,
        fields: {
          suspendedMs: "number",
          lagMs: "number",
          intervalMs: "number",
          suppressed: "number",
          announcedMs: "number",
        },
      },
    },
  },
  process: {
    description: "Failures of a whole process that nothing in it handled.",
    events: {
      "rejection.unhandled": {
        description:
          "A promise rejection reached the fatal rejection guard, which keeps the process running.",
        essential: true,
        fields: { kind: "label", ...ESSENTIAL_ERROR_FIELDS },
      },
      "uncaught-exception": {
        description:
          "An exception reached the top of the backend, which is about to die with it. `origin` says whether it was thrown or a rejected top-level await.",
        essential: true,
        fields: { origin: "label", ...ESSENTIAL_ERROR_FIELDS },
      },
      "child.reaped":
        "A macOS child whose exit Bun lost was reaped after its command settled, so it no longer waits as a zombie.",
      "child.reap-abandoned":
        "A child whose exit Bun lost was left unreaped: `reason` says whether it was never seen as a zombie (`not-a-zombie`), too many were pending (`capacity`), or `waitpid` failed.",
      "child.reap-unavailable":
        "waitpid could not be loaded, so children whose exit Bun lost stay zombies until this process exits.",
      ...THROTTLE_LOG_EVENTS,
    },
  },
});
