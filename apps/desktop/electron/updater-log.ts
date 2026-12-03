import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { redactSecrets } from "@orkestrator/protocol/secret-redaction";

/** electron-updater's `Logger` interface. */
export interface UpdaterLibraryLogger {
  info(message?: unknown): void;
  warn(message?: unknown): void;
  error(message?: unknown): void;
  debug?(message: string): void;
}

type UpdaterErrorSource = {
  prependListener(event: "error", listener: (error: Error) => void): unknown;
  on(event: "error", listener: () => void): unknown;
};

/** The library hands over strings or errors. Anything else has no safe form. */
function libraryFields(message: unknown) {
  if (message instanceof Error) return { error: formatLogError(message) };
  // Download URLs can carry signed query parameters.
  return { message: typeof message === "string" ? redactSecrets(message) : "[non-text]" };
}

/**
 * electron-updater defaults to `console`, and its debug output includes the
 * differential download plan: thousands of lines, most of a sampled day's log.
 * That plan sits at `debug`, off by default; turn it on
 * with `ORKESTRATOR_LOG_LEVEL=updater=debug`.
 *
 * `debug` reads as absent while the level is off because the library checks for
 * the method before it serializes the plan, so an unused plan is never built.
 *
 * The library echoes each emitted error as `Error: <stack or message>`. Keep
 * those echoes and differential-download fallbacks at warn. The controller
 * owns the structured event for emitted errors. Other errors may only be
 * reported here, so retain them at error.
 */
export function createUpdaterLibraryLogger(updater?: UpdaterErrorSource): UpdaterLibraryLogger {
  const log = createLogger("updater");
  const debug = (message: string) => log.debug("library.message", () => libraryFields(message));
  let errorEcho: string | undefined;
  // The upstream listener runs synchronously between these two listeners.
  // Match its exact echo so arbitrary install stderr beginning with "Error: "
  // still keeps its own severity.
  updater?.prependListener("error", (error) => {
    errorEcho = `Error: ${error.stack || error.message}`;
  });
  updater?.on("error", () => {
    errorEcho = undefined;
  });
  return {
    info: (message) => log.info("library.message", libraryFields(message)),
    warn: (message) => log.warn("library.message", libraryFields(message)),
    error: (message) => {
      const fields = libraryFields(message);
      if (typeof message === "string") {
        if (
          message === errorEcho ||
          message.startsWith("Cannot download differentially, fallback to full download:")
        ) {
          log.warn("library.message", fields);
          return;
        }
        if (
          message.startsWith('cannot close file "') ||
          message.startsWith("cannot close files:")
        ) {
          // The essential log drops vendor text. Use a specific event so the
          // filesystem fault is identifiable even without normal log saving.
          log.error("library.file-close-failed", fields);
          return;
        }
      }
      log.error("library.message", fields);
    },
    get debug() {
      return log.isEnabled("debug") ? debug : undefined;
    },
  };
}
