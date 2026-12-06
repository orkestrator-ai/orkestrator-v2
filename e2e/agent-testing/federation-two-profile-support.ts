/**
 * Pure helpers for `federation-two-profile.spec.ts` (to-dos 2190 (retired)
 * task 3 and 5840 (retired) tasks 1–2) and its loopback model
 * (`federation-two-profile-fake-model.ts`). Kept free of Playwright and
 * process state so `federation-two-profile-support.test.ts` can run them in
 * the default suite.
 *
 * Nothing here keeps a prompt, a payload body or a credential: frames are
 * reduced to event names, node ids and frame kinds.
 */
import { RELAYED_NODE_EVENT, RELAYED_NODE_EVENT_PREFIX } from "@orkestrator/protocol/node-events";
import {
  PUSH_CHANGED_EVENT,
  PUSH_RESYNC_EVENT,
  PUSH_SET_SUBSCRIPTIONS_COMMAND,
  parsePushChangedPayload,
  parsePushResyncPayload,
  parsePushSetSubscriptionsResult,
} from "@orkestrator/protocol/push-events";

export const FAKE_MODEL_ID = "federation-hold-1";
export const PI_PROVIDER = "federation-fake";
export const MODEL_REF = `${PI_PROVIDER}/${FAKE_MODEL_ID}`;

/** A request whose latest user message carries this is parked until `POST /__release`. */
export const HOLD_MARKER = "[federation-two-profile:hold]";

/** The gateway's event stream path and its per-node opt-in (`GATEWAY_RELAYED_EVENTS_PARAM`). */
export const EVENTS_PATH = "/__orkestrator/events";
export const RELAYED_EVENTS_PARAM = "relayedEvents";

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : "",
    )
    .join("");
}

function latestUserText(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as { role?: unknown; content?: unknown } | null;
    if (message?.role === "user") return messageText(message.content);
  }
  return undefined;
}

/** Whether the fake parks this request: its latest user message carries the hold marker. */
export function shouldHold(messages: unknown): boolean {
  return latestUserText(messages)?.includes(HOLD_MARKER) ?? false;
}

/** What a stream of the gateway is, by its URL. */
export type StreamKind = "main" | "relayed" | "terminal" | "other";

export interface StreamDescription {
  kind: StreamKind;
  /** The main stream asked for per-node relayed events. */
  perNode: boolean;
  /** Node ids a relayed stream's filter names, sorted. */
  relayedNodes: string[];
}

/**
 * Reads a stream URL the way the gateway does (`gateway-handlers.ts`): a
 * stream whose `includeEvents` are all per-node relayed names is a relayed
 * stream; one with no filter but `excludeEvents` is the main stream; one that
 * includes only `terminal-output-` names is a terminal stream.
 */
export function describeStream(url: string): StreamDescription {
  const parsed = new URL(url, "http://loopback.invalid");
  if (parsed.pathname !== EVENTS_PATH) return { kind: "other", perNode: false, relayedNodes: [] };
  const included = (parsed.searchParams.get("includeEvents") ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  const perNode = parsed.searchParams.get(RELAYED_EVENTS_PARAM) === "per-node";
  if (included.length === 0) return { kind: "main", perNode, relayedNodes: [] };
  if (included.every((name) => name.startsWith(RELAYED_NODE_EVENT_PREFIX))) {
    return {
      kind: "relayed",
      perNode: false,
      relayedNodes: included.map((name) => name.slice(RELAYED_NODE_EVENT_PREFIX.length)).sort(),
    };
  }
  if (included.every((name) => name.startsWith("terminal-output-"))) {
    return { kind: "terminal", perNode: false, relayedNodes: [] };
  }
  return { kind: "other", perNode, relayedNodes: [] };
}

/** One gateway frame, reduced to what evidence may hold. */
export interface FrameFacts {
  /** The frame's event name; `relayed-node-event:<id>` keeps its node id. */
  event: string;
  /** For a relayed frame (either name): the node it came from. */
  nodeId?: string;
  /** For a relayed frame: `event` or `resync`. */
  relayedKind?: string;
  /** For a relayed `event` frame: the leaf's own event name. */
  relayedEvent?: string;
}

/**
 * Reads one SSE `data` field; null for anything that is not a gateway frame.
 * The spec's stream recorder keeps raw `data` in the page and reduces every
 * frame through this before comparing or writing anything.
 */
export function frameFacts(data: string): FrameFacts | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const { event, payload } = parsed as { event?: unknown; payload?: unknown };
  if (typeof event !== "string") return null;
  const facts: FrameFacts = { event };
  if (event === RELAYED_NODE_EVENT || event.startsWith(RELAYED_NODE_EVENT_PREFIX)) {
    const relayed = (payload ?? {}) as { nodeId?: unknown; kind?: unknown; event?: unknown };
    if (typeof relayed.nodeId === "string") facts.nodeId = relayed.nodeId;
    if (typeof relayed.kind === "string") facts.relayedKind = relayed.kind;
    if (typeof relayed.event === "string") facts.relayedEvent = relayed.event;
  }
  return facts;
}

/** Whether a frame carries another node's event under either relayed name. */
export function isRelayedFrame(facts: FrameFacts): boolean {
  return facts.event === RELAYED_NODE_EVENT || facts.event.startsWith(RELAYED_NODE_EVENT_PREFIX);
}

/** How far behind one view was, per transition, in milliseconds. */
export interface LagSummary {
  count: number;
  minMs: number;
  medianMs: number;
  maxMs: number;
}

export function lagSummary(samples: readonly number[]): LagSummary {
  if (samples.length === 0) return { count: 0, minMs: 0, medianMs: 0, maxMs: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  return {
    count: sorted.length,
    minMs: sorted[0]!,
    medianMs: Math.round(median),
    maxMs: sorted[sorted.length - 1]!,
  };
}

/**
 * One push frame (`push.changed` or `push.resync`) a page's stream carried,
 * for the relayed-push case (push-events.md, "Two profiles, one leaf"). Keys are session ids the
 * spec compares in memory; only counts and timings reach the summary.
 */
export type PushFrameFacts =
  | {
      kind: "changed";
      seq: number;
      changes: Array<{ topic: string; key: string; nodeId?: string }>;
    }
  | { kind: "resync"; seq: number; reason: string; nodeId?: string };

/** Reads one SSE `data` field as a push frame; null for anything else. */
export function pushFrameFacts(data: string): PushFrameFacts | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const { event, payload } = parsed as { event?: unknown; payload?: unknown };
  if (event === PUSH_CHANGED_EVENT) {
    const changed = parsePushChangedPayload(payload);
    if (!changed) return null;
    return {
      kind: "changed",
      seq: changed.seq,
      changes: changed.changes.map(({ topic, key, nodeId }) => ({
        topic,
        key,
        ...(nodeId === undefined ? {} : { nodeId }),
      })),
    };
  }
  if (event === PUSH_RESYNC_EVENT) {
    const resync = parsePushResyncPayload(payload);
    if (!resync) return null;
    return {
      kind: "resync",
      seq: resync.seq,
      reason: resync.reason,
      ...(resync.nodeId === undefined ? {} : { nodeId: resync.nodeId }),
    };
  }
  return null;
}

/**
 * How many times one stream's `seq` skipped forward: each frame must follow
 * the last by one. A `seq` at or below the last starts a new connection (the
 * stream reconnected), which is not a gap.
 */
export function seqGaps(seqs: readonly number[]): number {
  let gaps = 0;
  for (let index = 1; index < seqs.length; index += 1) {
    if (seqs[index]! > seqs[index - 1]! + 1) gaps += 1;
  }
  return gaps;
}

/** A frame as a page recorded it: when it arrived (the page's clock, this host's). */
export type TimedPushFrame = PushFrameFacts & { at: number };

/** The changes to one node's key, at or after `since`, in arrival order. */
export function changesFor(
  frames: readonly TimedPushFrame[],
  match: { nodeId: string; topic: string; key: string; since: number },
): number[] {
  const times: number[] = [];
  for (const frame of frames) {
    if (frame.kind !== "changed" || frame.at < match.since) continue;
    if (
      frame.changes.some(
        (change) =>
          change.nodeId === match.nodeId &&
          change.topic === match.topic &&
          change.key === match.key,
      )
    ) {
      times.push(frame.at);
    }
  }
  return times;
}

/** `node-reset` resyncs for one node, at or after `since`, in arrival order. */
export function nodeResets(
  frames: readonly TimedPushFrame[],
  nodeId: string,
  since: number,
): number[] {
  return frames
    .filter(
      (frame) =>
        frame.kind === "resync" &&
        frame.at >= since &&
        frame.reason === "node-reset" &&
        frame.nodeId === nodeId,
    )
    .map((frame) => frame.at);
}

/** One `push_set_subscriptions` call a page made for a node, and how it was answered. */
export interface PushSetCallFacts {
  setRevision: number;
  /** The keys asked for, by topic: compared in memory, never written. */
  keys: Array<{ topic: string; key: string }>;
  status: "applied" | "superseded" | "refused" | "unreadable";
  /** Keys answered `ok`, by key. */
  okKeys: string[];
}

export type TimedPushSetCall = PushSetCallFacts & { requestedAt: number; answeredAt: number };

/** The newest applied set initiated after the trigger, even if replies complete out of order. */
export function latestAppliedSetAfter(
  calls: readonly TimedPushSetCall[],
  since: number,
): TimedPushSetCall | undefined {
  let latest: TimedPushSetCall | undefined;
  for (const call of calls) {
    if (
      call.status === "applied" &&
      call.requestedAt > since &&
      (!latest || call.requestedAt > latest.requestedAt)
    ) {
      latest = call;
    }
  }
  return latest;
}

/**
 * Reads one invoke request and its answer as a node set call; null when the
 * request is not `push_set_subscriptions` for `nodeId`.
 */
export function pushSetCallFacts(
  requestBody: string | null,
  responseBody: unknown,
  nodeId: string,
): PushSetCallFacts | null {
  let request: { command?: unknown; args?: Record<string, unknown> };
  try {
    request = JSON.parse(requestBody ?? "") as typeof request;
  } catch {
    return null;
  }
  if (request?.command !== PUSH_SET_SUBSCRIPTIONS_COMMAND) return null;
  const args = request.args ?? {};
  if (args.nodeId !== nodeId) return null;
  const keys = Array.isArray(args.subscriptions)
    ? args.subscriptions.flatMap((entry) => {
        const { topic, key } = (entry ?? {}) as { topic?: unknown; key?: unknown };
        return typeof topic === "string" && typeof key === "string" ? [{ topic, key }] : [];
      })
    : [];
  const result = parsePushSetSubscriptionsResult(
    (responseBody as { result?: unknown } | null)?.result,
  );
  return {
    setRevision: typeof args.setRevision === "number" ? args.setRevision : 0,
    keys,
    status: result?.status ?? "unreadable",
    okKeys:
      result?.status === "applied"
        ? result.subscriptions.filter((entry) => entry.status === "ok").map((entry) => entry.key)
        : [],
  };
}
