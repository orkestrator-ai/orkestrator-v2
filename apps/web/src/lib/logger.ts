import {
  createLogger as createAreaLogger,
  deferLogVocabulary,
  type LogEventOf,
  type Logger,
} from "@orkestrator/protocol/logger-core";
import type { RendererLogArea } from "@orkestrator/protocol/log-vocabulary/renderer";

/**
 * The renderer's logger: `@orkestrator/protocol/logger-core` with the
 * renderer's own areas, which load after the first paint rather than in it
 * (efficiency item 2011). Renderer code imports the logger from here, never
 * from `@orkestrator/protocol/logger`, which carries every area's sentences;
 * `startup-closure.test.ts` keeps that module out of the startup graph.
 *
 * An entry written before the areas arrive is held, in order, and written
 * through the same checks once they do (`deferLogVocabulary`). A process that
 * registered them already (a test preloading `logger.ts`) holds nothing.
 */
export * from "@orkestrator/protocol/logger-core";

const vocabularyStart = Promise.withResolvers<void>();

/** The renderer calls this after its first committed frame, or when startup fails. */
export function startRendererLogVocabulary(): void {
  vocabularyStart.resolve();
}

void deferLogVocabulary(() =>
  vocabularyStart.promise.then(() =>
    import("@orkestrator/protocol/log-vocabulary/renderer").then(
      (module) => module.RENDERER_LOG_VOCABULARY,
    ),
  ),
);

/** `createLogger` for the renderer's areas only: any other is a type error. */
export function createLogger<Area extends RendererLogArea>(area: Area): Logger<LogEventOf<Area>> {
  return createAreaLogger(area);
}
