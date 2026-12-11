/**
 * The request waterfall of one environment switch (ui-performance 3004,
 * PL-5): when each gateway request started and finished, relative to the
 * click, and how many dependent round trips stood before each painted part.
 *
 * "Dependent" is read from timing alone: a request is one round trip deeper
 * than the deepest request that had finished before it started. Over a slow
 * link (150 ms each way) a request that waited for another's answer starts
 * after it, so this counts the sequential waves the page went through. It is
 * an upper bound on true data dependency: an unrelated request that happened
 * to start late counts as dependent too. `chainTo` therefore also returns the
 * request names on the chain, so a reader can check each link.
 *
 * Only command names, fixture tab ids and times are kept.
 */

export interface WaterfallRequest {
  command: string;
  /** A fixture tab or pane associated with the request, or null. */
  subject: string | null;
  startMs: number;
  /** Null for a request that never finished in the window (an event stream). */
  endMs: number | null;
  /** Browser-reported encoded bytes transferred, when available. */
  encodedBytes?: number | null;
}

export interface WaterfallEntry extends WaterfallRequest {
  /** 1 for a request that started before any request in the window finished. */
  depth: number;
  /** Index of the deepest request that finished before this one started, or null. */
  after: number | null;
}

/** Sorts by start and assigns each request its round-trip depth. */
export function buildWaterfall(requests: readonly WaterfallRequest[]): WaterfallEntry[] {
  const sorted = [...requests].sort((left, right) => left.startMs - right.startMs);
  const entries: WaterfallEntry[] = [];
  for (const request of sorted) {
    let depth = 1;
    let after: number | null = null;
    for (const [index, earlier] of entries.entries()) {
      if (earlier.endMs === null || earlier.endMs > request.startMs) continue;
      // Prefer the latest-finishing predecessor among the deepest: it is the
      // one the request most plausibly waited for.
      const candidate = earlier.depth + 1;
      if (
        candidate > depth ||
        (candidate === depth && after !== null && earlier.endMs > (entries[after]!.endMs ?? 0))
      ) {
        depth = candidate;
        after = index;
      }
    }
    entries.push({ ...request, depth, after });
  }
  return entries;
}

export interface WaterfallChain {
  /** Dependent round trips finished before `atMs`. */
  roundTrips: number;
  /** The chain's requests, first to last. */
  requests: Array<{ command: string; subject: string | null; startMs: number; endMs: number }>;
}

/**
 * The deepest chain of requests that had finished by `atMs` (a part's paint),
 * optionally ending in a request for one subject (the focused tab).
 */
export function chainTo(
  entries: readonly WaterfallEntry[],
  atMs: number,
  subject?: string,
): WaterfallChain {
  let last: number | null = null;
  for (const [index, entry] of entries.entries()) {
    if (entry.endMs === null || entry.endMs > atMs) continue;
    if (subject !== undefined && entry.subject !== subject) continue;
    const best = last === null ? null : entries[last]!;
    if (
      best === null ||
      entry.depth > best.depth ||
      (entry.depth === best.depth && entry.endMs > (best.endMs ?? 0))
    ) {
      last = index;
    }
  }
  const chain: WaterfallChain["requests"] = [];
  for (let index = last; index !== null; index = entries[index]!.after) {
    const entry = entries[index]!;
    chain.unshift({
      command: entry.command,
      subject: entry.subject,
      startMs: entry.startMs,
      endMs: entry.endMs ?? entry.startMs,
    });
  }
  return { roundTrips: chain.length, requests: chain };
}

const FIXTURE_ID = /^switch-[a-e]-(?:t1|t2|a1|a2|file|terminals|agents|files)$/;

/**
 * The fixture tab or pane a request is about, read from its arguments: a
 * string equal to a fixture id, or one that ends in one after a separator
 * (terminal session ids embed the tab id), or a session id an earlier
 * answer for that subject returned (`aliases`). Anything else is not reported.
 */
export function requestSubject(
  args: unknown,
  aliases: ReadonlyMap<string, string> = new Map(),
  depth = 0,
): string | null {
  if (typeof args === "string") {
    if (FIXTURE_ID.test(args)) return args;
    const alias = aliases.get(args);
    if (alias) return alias;
    const match = /(switch-[a-e]-(?:t1|t2|a1|a2|file))(?:$|[^\w-])/.exec(args);
    return match ? match[1]! : null;
  }
  if (depth > 2 || args === null || typeof args !== "object") return null;
  for (const value of Array.isArray(args) ? args : Object.values(args)) {
    const found = requestSubject(value, aliases, depth + 1);
    if (found) return found;
  }
  return null;
}

/** Session ids in an answer about a subject, so later requests naming them count for it. */
export function sessionIdsIn(answer: unknown): string[] {
  if (typeof answer === "string") return answer.length <= 200 ? [answer] : [];
  if (answer === null || typeof answer !== "object" || Array.isArray(answer)) return [];
  const ids: string[] = [];
  for (const [key, value] of Object.entries(answer)) {
    if (/sessionId$/i.test(key) && typeof value === "string" && value.length <= 200)
      ids.push(value);
  }
  return ids;
}
