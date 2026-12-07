import type { LogAreaSpec } from "./log-vocabulary/define.js";

/**
 * The areas this process's logger accepts, each looked up on its own
 * (efficiency item 2011). `logger.ts` registers all of `log-vocabulary/` when it
 * loads, so every process that imports it accepts every area, as before. The
 * renderer imports `logger-core.ts` instead and registers its own areas after
 * its first paint (`deferLogVocabulary`), so the vocabulary's sentences are
 * not part of the code a window loads before it can draw.
 *
 * Browser-safe, with no runtime imports.
 */
const registered = new Map<string, LogAreaSpec>();
let generation = 0;

/** Adds areas, replacing any of the same name. Registering a set twice changes nothing. */
export function registerLogAreas(areas: Readonly<Record<string, LogAreaSpec>>): void {
  let changed = false;
  for (const area of Object.keys(areas)) {
    const spec = areas[area]!;
    if (registered.get(area) === spec) continue;
    registered.set(area, spec);
    changed = true;
  }
  if (changed) generation += 1;
}

/** The area's definition, or undefined while it is not registered. */
export function registeredLogArea(area: string): LogAreaSpec | undefined {
  return registered.get(area);
}

/** Moves whenever an area is added, so a logger can cache what it derived from one. */
export function logAreasGeneration(): number {
  return generation;
}
