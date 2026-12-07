import { registerLogAreas } from "./log-areas.js";
import { LOG_VOCABULARY } from "./log-vocabulary/index.js";

/**
 * The application logger with every area of `log-vocabulary/` registered: what
 * the backend, the bridges, Electron main and the CLI import. The logger itself
 * is `logger-core.ts`; docs/architecture/logging.md is the guide.
 *
 * Registered while this module loads, so anything that imports it can log any
 * area from its first line. The renderer imports `logger-core.ts` through
 * `apps/web/src/lib/logger.ts` instead, so its first paint does not carry the
 * vocabulary (efficiency item 2011).
 */
registerLogAreas(LOG_VOCABULARY);

export * from "./logger-core.js";
