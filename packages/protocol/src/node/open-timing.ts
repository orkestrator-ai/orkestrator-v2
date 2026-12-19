import { AsyncLocalStorage } from "node:async_hooks";
import { createLogger } from "../logger.js";
import { READ_THRESHOLD_MS, timingId, isTimingLabel } from "../open-timing.js";

const log = createLogger("backend");
const desktop = createLogger("desktop");
const claude = createLogger("bridge.claude");
const codex = createLogger("bridge.codex");
type Event =
  | "read.slow"
  | "relay.slow"
  | "invoke.slow"
  | "scope.opened"
  | "claude.hydrated"
  | "claude.evicted"
  | "codex.attached";
type Fields = Record<string, number | string | boolean | undefined>;

// A new object per admitted read, including each member of a batch.
// Store only primitive measurements. A shared source belongs to its starter.
export interface ReadTiming {
  bytes?: number;
  encodeMs?: number;
  joined?: boolean;
  openId?: string;
  providerMs?: number;
  reuseMs?: number;
  spawnMs?: number;
  healthMs?: number;
  admissionMs?: number;
  bridgeMs?: number;
  bridgeBodyMs?: number;
  statusMs?: number;
  mappingMs?: number;
  containerLaunchMs?: number;
  trustedMs?: number;
  fenceMs?: number;
  sourceMs?: number;
  normalizeMs?: number;
  schedulerWaitMs?: number;
  source?: string;
  rolloutBytes?: number;
}
export const activeRead = new AsyncLocalStorage<ReadTiming>();
export function phaseStart() {
  return activeRead.getStore() ? performance.now() : undefined;
}
export function phaseEnd(
  key: Exclude<keyof ReadTiming, "openId" | "source" | "rolloutBytes" | "bytes" | "joined">,
  start: number | undefined,
) {
  const t = activeRead.getStore();
  if (t && start !== undefined) t[key] = (t[key] ?? 0) + performance.now() - start;
}
export const OPEN_HEADER = "x-orkestrator-open-id";
/**
 * A bridge route joins an open only when the backend named one. Requests
 * without the header (every background poll) enter no async context.
 */
export function bridgeTiming(id: unknown, next: () => Promise<void>) {
  const openId = timingId(id);
  return openId ? activeRead.run({ openId }, next) : next();
}
interface Stats {
  count: number;
  slow: number;
  maxMs: number;
  last: number;
  folded: number;
}
// Only the static event set and bounded command labels can allocate a bucket:
// the fixed read list, or a command its backend answered (`answeredCommand`),
// at most MAX_SITES per event. Form display names when diagnostics are
// requested, outside the polling path.
const MAX_SITES = 128;
const totals = new Map<Event, Map<string | undefined, Stats>>();
export function timingTotals() {
  return Array.from(totals, ([event, sites]) =>
    Array.from(sites, ([command, { count, slow, maxMs }]) => ({
      site: command ? event + "." + command : event,
      count,
      slow,
      maxMs,
    })),
  ).flat();
}
// Only slow samples of these compete for a line; the rest are counted.
const THRESHOLDED: ReadonlySet<Event> = new Set(["read.slow", "relay.slow", "invoke.slow"]);
// Low-volume, user-driven events: every sample is logged. Hydration and
// reattach are one per conversation a user opens; folding them would keep
// the first (often fast) sample of a minute and hide a later slow one.
const UNFOLDED: ReadonlySet<Event> = new Set(["scope.opened", "claude.hydrated", "codex.attached"]);
export function recordTiming(
  event: Event,
  durationMs: number,
  fields: Fields | ReadTiming,
  command?: string,
) {
  if (command !== undefined && !isTimingLabel(command)) command = undefined;
  let sites = totals.get(event);
  if (!sites) {
    sites = new Map();
    totals.set(event, sites);
  }
  let stats = sites.get(command);
  if (!stats && command !== undefined && sites.size >= MAX_SITES) {
    command = undefined;
    stats = sites.get(command);
  }
  if (!stats) {
    stats = { count: 0, slow: 0, maxMs: 0, last: -Infinity, folded: 0 };
    sites.set(command, stats);
  }
  stats.count++;
  stats.maxMs = Math.max(stats.maxMs, Math.round(durationMs));
  // `slow` means at or over the threshold for every event, logged or not.
  if (durationMs >= READ_THRESHOLD_MS) stats.slow++;
  if (THRESHOLDED.has(event) && durationMs < READ_THRESHOLD_MS) return;
  const now = performance.now();
  if (!UNFOLDED.has(event) && now - stats.last < 60000) {
    stats.folded++;
    return;
  }
  stats.last = now;
  const folded = stats.folded;
  stats.folded = 0;
  const detail = { command, durationMs: Math.round(durationMs), folded, ...fields };
  switch (event) {
    case "scope.opened":
    case "invoke.slow":
      return desktop.info(event, detail);
    case "claude.evicted":
    case "claude.hydrated":
      return claude.info(event, detail);
    case "codex.attached":
      return codex.info(event, detail);
    default:
      return log.info(event, detail);
  }
}
