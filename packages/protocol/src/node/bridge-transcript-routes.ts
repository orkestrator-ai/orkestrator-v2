/**
 * Route bodies for a bridge's transcript reads, from one read source.
 *
 * `GET /session/:id/transcript`, `/transcript/detail` and `/transcript/page`
 * must agree about what they read: the same message array, generation,
 * content epoch and completeness. A detail locator or history cursor minted by
 * one is otherwise resolved against a different history by another. Each
 * bridge therefore builds one {@link BridgeTranscriptSource} per request and
 * passes it to these helpers, which own the query parsing and the contract's
 * in-band answers so the five bridges cannot drift apart.
 *
 * An unknown session answers `detail` and `page` in band (`missing` and
 * `expired`), never 404: the backend reads 404/405 from these routes as "this
 * bridge predates the route" and would otherwise stop asking a current bridge.
 */

import {
  boundToolOutputError,
  parseToolOutputReadInput,
  sliceToolOutput,
  type NativeAgentToolOutputRead,
} from "../native-agent-tool-output.js";
import {
  bridgeDetailLocatorArchive,
  bridgeTranscriptPage,
  bridgeTranscriptPageWithEarlier,
  bridgeTranscriptSummaryUpdate,
  readBridgeTranscriptDetail,
  locateBridgeTranscriptDetail,
  type BridgeEarlierHistory,
  type BridgeTranscriptDetailResponse,
  type BridgeTranscriptPageResponse,
  type BridgeTranscriptSummaryUpdate,
} from "./bridge-transcript-summary.js";
import { bridgeTranscriptUpdate } from "./progressive-transcript.js";

/** Everything a transcript route reads, computed once per request. */
export interface BridgeTranscriptSource<T extends { content: string; parts: unknown[] }> {
  messages: readonly T[];
  sessionIdentity: string;
  generation: string | number;
  contentEpoch: string | number;
  revision?: number;
  complete: boolean;
  freshness?: "cached" | "current";
  title?: string;
  /**
   * Ids of rows the bridge changed recently, newest first (a
   * `RecentlyRevisedRows` list). Those before the live window travel
   * with the summary so readers refresh their copies of them.
   */
  revisedMessageIds?: readonly string[];
  revisedRowsOverflowVersion?: number;
  /**
   * History before `messages[0]` that the bridge reads on demand. A bridge
   * that sets it serves its sub-reads through the `...WithEarlier` helpers
   * below: the summary then names cursors and locators only they can resolve.
   */
  earlier?: BridgeEarlierHistory;
}

/** A query-string reader: `URLSearchParams#get` and Hono's `c.req.query` both fit. */
export type BridgeTranscriptQuery = (name: string) => string | null | undefined;

/**
 * `GET /session/:id/transcript`: the v2 summary envelope for `version=2`,
 * otherwise the unchanged v1 envelope. Both read the same source, so a v2
 * reader and an older v1 reader of one session see the same history.
 */
export function bridgeTranscriptRouteBody<T extends { content: string; parts: unknown[] }>(
  source: BridgeTranscriptSource<T>,
  query: BridgeTranscriptQuery,
): ReturnType<typeof bridgeTranscriptUpdate<T>> | BridgeTranscriptSummaryUpdate {
  const options = {
    sessionIdentity: source.sessionIdentity,
    generation: source.generation,
    contentEpoch: source.contentEpoch,
    revision: source.revision,
    limit: Number(query("limit")),
    targetBytes: Number(query("targetBytes")),
    knownToken: query("knownToken") ?? undefined,
    complete: source.complete,
    freshness: source.freshness,
    title: source.title,
  };
  return query("version") === "2"
    ? bridgeTranscriptSummaryUpdate(source.messages, {
        ...options,
        pages: true,
        earlierHistory: source.earlier?.available === true,
        revisedRowsOverflowVersion: source.revisedRowsOverflowVersion,
        ...(source.revisedMessageIds ? { revisedMessageIds: source.revisedMessageIds } : {}),
      })
    : bridgeTranscriptUpdate(source.messages, options);
}

/** `GET /session/:id/transcript/detail?locator=`. */
export function bridgeTranscriptDetailRouteBody<T extends { content: string; parts: unknown[] }>(
  source: BridgeTranscriptSource<T> | undefined,
  query: BridgeTranscriptQuery,
): BridgeTranscriptDetailResponse {
  if (!source) return { version: 1, status: "missing" };
  const locator = query("locator");
  if (!locator) return { version: 1, status: "invalid" };
  return readBridgeTranscriptDetail(source.messages, locator);
}

/**
 * The messages a locator resolves against: the source's own, or the earlier
 * block the locator names. A locator from a replaced source has expired.
 */
async function locatorMessages<T extends { content: string; parts: unknown[] }>(
  source: BridgeTranscriptSource<T>,
  locator: string,
): Promise<readonly unknown[] | "expired" | undefined> {
  const archive = bridgeDetailLocatorArchive(locator);
  if (!archive) return source.messages;
  if (archive.g !== String(source.generation) || archive.e !== String(source.contentEpoch)) {
    return "expired";
  }
  if (source.earlier?.available !== true) return undefined;
  return (await source.earlier.read(archive.s))?.messages;
}

/** {@link bridgeTranscriptDetailRouteBody} for a source with earlier history. */
export async function bridgeTranscriptDetailRouteBodyWithEarlier<
  T extends { content: string; parts: unknown[] },
>(
  source: BridgeTranscriptSource<T> | undefined,
  query: BridgeTranscriptQuery,
): Promise<BridgeTranscriptDetailResponse> {
  if (!source) return { version: 1, status: "missing" };
  const locator = query("locator");
  if (!locator) return { version: 1, status: "invalid" };
  const messages = await locatorMessages(source, locator);
  if (messages === "expired") return { version: 1, status: "expired" };
  return messages
    ? readBridgeTranscriptDetail(messages, locator)
    : { version: 1, status: "missing" };
}

/** A bounded slice of the exact body named by a summary locator. */
export function bridgeTranscriptOutputRouteBody<T extends { content: string; parts: unknown[] }>(
  source: BridgeTranscriptSource<T> | undefined,
  query: BridgeTranscriptQuery,
): NativeAgentToolOutputRead {
  if (!source) return { status: "missing" };
  return outputRead(source.messages, query);
}

/** {@link bridgeTranscriptOutputRouteBody} for a source with earlier history. */
export async function bridgeTranscriptOutputRouteBodyWithEarlier<
  T extends { content: string; parts: unknown[] },
>(
  source: BridgeTranscriptSource<T> | undefined,
  query: BridgeTranscriptQuery,
): Promise<NativeAgentToolOutputRead> {
  if (!source) return { status: "missing" };
  const locator = query("locator");
  if (!locator) return { status: "expired" };
  const messages = await locatorMessages(source, locator);
  return messages && messages !== "expired" ? outputRead(messages, query) : { status: "expired" };
}

function outputRead(
  messages: readonly unknown[],
  query: BridgeTranscriptQuery,
): NativeAgentToolOutputRead {
  const locator = query("locator");
  if (!locator) return { status: "expired" };
  const mode = query("mode") ?? undefined;
  const cursor = query("cursor");
  const anchor = query("anchor") ?? undefined;
  let request;
  try {
    request = parseToolOutputReadInput({
      environmentId: "",
      agent: "",
      logicalSessionKey: "",
      toolUseId: "output",
      mode,
      cursor: cursor == null ? undefined : Number(cursor),
      anchor,
      limit: Number(query("limit") ?? undefined),
    });
  } catch {
    return { status: "expired" };
  }
  const detail = locateBridgeTranscriptDetail(messages, locator);
  if (detail.status !== "ok") return { status: "expired" };
  return {
    status: "ok",
    // The backend's authoritative projection owns completion.
    complete: false,
    ...sliceToolOutput(detail.detail.toolOutput ?? "", request),
    ...(detail.detail.toolError
      ? { toolError: boundToolOutputError(detail.detail.toolError) }
      : {}),
  };
}

/** The transcript sub-routes: `/transcript/detail` and `/transcript/page`. */
export type BridgeTranscriptSubRead = "detail" | "page" | "output";

/** Whether a path segment after `/transcript` names one of the sub-routes. */
export function isBridgeTranscriptSubRead(segment: unknown): segment is BridgeTranscriptSubRead {
  return segment === "detail" || segment === "page" || segment === "output";
}

/** Dispatch for bridges whose router hands over the sub-route as a path segment. */
export function bridgeTranscriptSubReadBody<T extends { content: string; parts: unknown[] }>(
  source: BridgeTranscriptSource<T> | undefined,
  subRead: BridgeTranscriptSubRead,
  query: BridgeTranscriptQuery,
): BridgeTranscriptDetailResponse | BridgeTranscriptPageResponse | NativeAgentToolOutputRead {
  if (subRead === "output") return bridgeTranscriptOutputRouteBody(source, query);
  return subRead === "detail"
    ? bridgeTranscriptDetailRouteBody(source, query)
    : bridgeTranscriptPageRouteBody(source, query);
}

/** `GET /session/:id/transcript/page?cursor=&limit=&targetBytes=`. */
export function bridgeTranscriptPageRouteBody<T extends { content: string; parts: unknown[] }>(
  source: BridgeTranscriptSource<T> | undefined,
  query: BridgeTranscriptQuery,
): BridgeTranscriptPageResponse {
  // No session means no epoch the cursor could still name.
  if (!source) return { version: 1, status: "expired" };
  const cursor = query("cursor");
  if (!cursor) return { version: 1, status: "invalid" };
  return bridgeTranscriptPage(source.messages, {
    generation: source.generation,
    contentEpoch: source.contentEpoch,
    complete: source.complete,
    cursor,
    limit: Number(query("limit")),
    targetBytes: Number(query("targetBytes")),
  });
}

/**
 * {@link bridgeTranscriptPageRouteBody} for a source with earlier history:
 * the page that reaches the first message names the block before it, and a
 * cursor into a block is served from that block.
 */
export async function bridgeTranscriptPageRouteBodyWithEarlier<
  T extends { content: string; parts: unknown[] },
>(
  source: BridgeTranscriptSource<T> | undefined,
  query: BridgeTranscriptQuery,
): Promise<BridgeTranscriptPageResponse> {
  if (!source) return { version: 1, status: "expired" };
  const cursor = query("cursor");
  if (!cursor) return { version: 1, status: "invalid" };
  return bridgeTranscriptPageWithEarlier(source.messages, {
    generation: source.generation,
    contentEpoch: source.contentEpoch,
    complete: source.complete,
    cursor,
    limit: Number(query("limit")),
    targetBytes: Number(query("targetBytes")),
    ...(source.earlier ? { earlier: source.earlier } : {}),
  });
}
