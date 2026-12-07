import type { EssentialLogEvent, LogAreaSpec } from "./log-vocabulary/define.js";
import type { LogLevel } from "./logger-core.js";

export function declaredEssential(
  spec: LogAreaSpec | undefined,
  event: string,
  level: LogLevel,
): EssentialLogEvent | null {
  if (!spec || !Object.hasOwn(spec.events, event)) return null;
  const definition = spec.events[event]!;
  return typeof definition === "object" &&
    definition.essential &&
    (definition.minLevel !== "error" || level === "error")
    ? definition
    : null;
}

export function areaHasEssentialEvents(spec: LogAreaSpec | undefined): boolean {
  return (
    spec !== undefined &&
    Object.values(spec.events).some((event) => typeof event === "object" && event.essential)
  );
}

export function admitsEssentialEntry(
  area: string,
  spec: LogAreaSpec | undefined,
  event: string,
  level: LogLevel,
): boolean {
  if (area === "logging" && event === "essential.write-failed") return false;
  return level === "error" || declaredEssential(spec, event, level) !== null;
}
