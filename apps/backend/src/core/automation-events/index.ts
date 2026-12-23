// The automation-events domain's public surface: the event catalogue, saved
// events and the sources behind them. Re-export by name (never `export *`).
// The storage layer's store registry imports layout.js directly: routing it
// through here would close a runtime import cycle.
export { EventLedger } from "./ledger.js";
export { createAutomationEvents, type AutomationEventsRuntime } from "./runtime.js";
export {
  AutomationEventService,
  type AutomationEventServiceOptions,
  type AutomationEventWarning,
} from "./service.js";
export type {
  EventDetails,
  EventReading,
  EventRefresh,
  EventSource,
  EventTab,
  ReadContext,
  ReadingEvent,
  RefreshedSource,
  SourceReading,
  SubjectMemory,
} from "./types.js";
