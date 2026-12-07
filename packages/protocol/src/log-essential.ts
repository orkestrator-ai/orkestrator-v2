import { isEssentialLabel } from "./log-essential-labels.js";
import type { LogErrorDetails } from "./log-error.js";
import {
  areaHasEssentialEvents,
  admitsEssentialEntry,
  declaredEssential,
} from "./log-essential-events.js";
import { shippedLogArea } from "./log-vocabulary/index.js";
import type { EssentialFieldKind } from "./log-vocabulary/define.js";
import type { LogLevel, LogRecord, LogWireValue } from "./logger-core.js";

export { CODEX_ROUTE_TEMPLATES, isEssentialLabel } from "./log-essential-labels.js";

/**
 * Decides what the always-on essential log may hold; `node/essential-log.ts`
 * writes it. Projection uses the shipped definitions so standalone consumers
 * and persistent log writers agree regardless of module load order.
 *
 * Nobody chose to save this, so nothing reaches it because a call site passed it:
 * an essential event keeps only the fields its definition declares, and any other
 * `error` keeps numbers, booleans and a short list of fixed labels. An error
 * keeps its identity. Its message, stack and cause never do.
 */

const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/**
 * String fields an `error` nobody declared may keep. Each holds a static name at
 * every site that sets it: the throttled event, an error code or type, a part of
 * startup or shutdown, a classified reason, a signal.
 */
const UNDECLARED_ERROR_LABELS: ReadonlySet<string> = new Set([
  "site",
  "kind",
  "step",
  "reason",
  "signal",
  "code",
]);

// Fixed names only: scalar values do not make an arbitrary key content-free.
const UNDECLARED_ERROR_SCALARS: Readonly<Record<string, EssentialFieldKind>> = {
  attempts: "number",
  retried: "boolean",
  exitCode: "number",
  errno: "number",
  suppressed: "number",
  windowSeconds: "number",
  droppedFields: "number",
};

const ERROR_IDENTITY_KINDS: Readonly<Partial<Record<keyof LogErrorDetails, EssentialFieldKind>>> = {
  name: "label",
  code: "label",
  errno: "number",
  syscall: "label",
  exitCode: "number",
  signal: "label",
  outputOmitted: "boolean",
  errorCount: "number",
};

/** Whether an area in the shipped vocabulary declares any essential event. */
export function hasEssentialEvents(area: string): boolean {
  return areaHasEssentialEvents(shippedLogArea(area));
}

/** Whether the shipped vocabulary admits an entry to the essential log. */
export function isEssentialEntry(area: string, event: string, level: LogLevel): boolean {
  return admitsEssentialEntry(area, shippedLogArea(area), event, level);
}

function fits(
  kind: EssentialFieldKind,
  value: LogWireValue,
  area: string,
  event: string,
  field: string,
): boolean {
  if (value === null) return true;
  switch (kind) {
    case "number":
      return typeof value === "number";
    case "boolean":
      return typeof value === "boolean";
    case "label":
      return (
        typeof value === "number" ||
        (typeof value === "string" && isEssentialLabel(area, event, field, value))
      );
  }
}

/**
 * The entry as the essential log may hold it, or null if it does not belong
 * there. Field by field it builds a new record, so anything added to a record
 * later stays out until someone lists it here.
 */
export function projectEssentialRecord(record: LogRecord, fallbackTs: string): LogRecord | null {
  if (!isEssentialEntry(record.area, record.event, record.level)) return null;
  const declared = declaredEssential(shippedLogArea(record.area), record.event, record.level);
  const kept: Record<string, LogWireValue> = {};
  let unfit = 0;

  const admit = (name: string, kind: EssentialFieldKind | undefined, value: LogWireValue) => {
    if (kind && fits(kind, value, record.area, record.event, name)) kept[name] = value;
    else unfit += 1;
  };
  const admitScalar = (name: string, value: string | number | boolean | null) => {
    // The hop that relayed a bridge's entry sets `source` itself: `kind:environment`.
    if (name === "source") admit(name, "label", value);
    else if (declared) {
      if (Object.hasOwn(declared.fields, name)) admit(name, declared.fields[name], value);
    } else if (typeof value === "string") {
      admit(name, UNDECLARED_ERROR_LABELS.has(name) ? "label" : undefined, value);
    } else {
      admit(
        name,
        Object.hasOwn(UNDECLARED_ERROR_SCALARS, name)
          ? UNDECLARED_ERROR_SCALARS[name]
          : UNDECLARED_ERROR_LABELS.has(name)
            ? "label"
            : undefined,
        value,
      );
    }
  };

  for (const [name, value] of Object.entries(record.fields ?? {})) {
    if (typeof value !== "object" || value === null) {
      admitScalar(name, value);
      continue;
    }
    if (!declared && name !== "error") {
      unfit += 1;
      continue;
    }
    for (const key of Object.keys(ERROR_IDENTITY_KINDS) as Array<keyof LogErrorDetails>) {
      const part = value[key];
      if (part === undefined) continue;
      const leaf = `${name}.${key}`;
      if (declared && !Object.hasOwn(declared.fields, leaf)) continue;
      admit(leaf, ERROR_IDENTITY_KINDS[key], part as string | number | boolean);
    }
  }
  if (unfit > 0) kept.droppedFields = unfit;

  return {
    orklog: 1,
    // A relayed timestamp is whatever the line said, so it has to look like one.
    ts: TIMESTAMP_PATTERN.test(record.ts) ? record.ts : fallbackTs,
    level: record.level,
    area: record.area,
    event: record.event,
    ...(Object.keys(kept).length > 0 ? { fields: kept } : {}),
  };
}
