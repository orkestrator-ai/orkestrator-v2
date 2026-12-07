/**
 * Backend side of the bridge transcript v2 contract
 * (`packages/protocol/src/node/bridge-transcript-summary.ts`).
 *
 * Capabilities are learned from answers, never assumed: a bridge that predates
 * v2 ignores `version=2` and answers its v1 envelope, which is read as v1 and
 * remembered, so an old bridge costs no extra round trip. A 404/405 from the
 * detail or page route means the route does not exist on this bridge. A
 * timeout, a 5xx or a malformed body proves nothing about capability and is
 * reported as a failed read instead.
 *
 * One instance lives on each `HttpBridgeProvider`, and a provider serves one
 * bridge connection, so every answer here is scoped to one bridge generation.
 * Negative answers still expire, because a bridge can be upgraded in place.
 */
import {
  TOOL_OUTPUT_ERROR_MAX_BYTES,
  clampToolOutputLimit,
  type NativeAgentToolOutputRead,
  type ToolOutputReadRequest,
} from "@orkestrator/protocol/native-agent-tool-output";
import {
  BRIDGE_PAGE_OVERSIZED_ROW_MAX_BYTES,
  bridgeTranscriptPageCursorFor,
  parseBridgeTranscriptDetailResponse,
  parseBridgeTranscriptPageResponse,
  parseBridgeTranscriptSummaryUpdate,
} from "@orkestrator/protocol/node/bridge-transcript-summary";
import {
  ProviderUnavailableError,
  type BridgeConnection,
  type ProviderTranscriptDetail,
  type ProviderTranscriptPage,
  type ProviderTranscriptSnapshot,
} from "../agent-provider-contract.js";
import type { HttpBridgeAgent } from "./catalog.js";
import { asRecord } from "../agent-provider-runtime.js";
import { assertOk, boundedJson, bridgeFetch } from "./transport.js";

/** How long a "this bridge does not serve it" answer is trusted. */
export const TRANSCRIPT_V2_NEGATIVE_TTL_MS = 10 * 60_000;
/** A detail envelope: the 16 MiB image ceiling plus room for its JSON wrapper. */
const DETAIL_RESPONSE_MAX_BYTES = 16 * 1024 * 1024 + 64 * 1024;
/** A page envelope: a lone row over the page target is sent whole, up to its ceiling. */
const PAGE_RESPONSE_MAX_BYTES = BRIDGE_PAGE_OVERSIZED_ROW_MAX_BYTES + 64 * 1024;
const TRANSCRIPT_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;

type Feature = "summaries" | "details" | "pages" | "output";

export class HttpBridgeTranscriptCapabilities {
  private readonly unsupportedUntil = new Map<Feature, number>();

  constructor(private readonly now: () => number = Date.now) {}

  supports(feature: Feature): boolean {
    const until = this.unsupportedUntil.get(feature);
    if (until === undefined) return true;
    if (this.now() < until) return false;
    this.unsupportedUntil.delete(feature);
    return true;
  }

  markUnsupported(feature: Feature): void {
    this.unsupportedUntil.set(feature, this.now() + TRANSCRIPT_V2_NEGATIVE_TTL_MS);
  }

  markSupported(feature: Feature): void {
    this.unsupportedUntil.delete(feature);
  }
}

interface ReadInput {
  agent: HttpBridgeAgent;
  connection: BridgeConnection;
  fetchImpl: typeof fetch;
  sessionId: string;
}

function historyEpoch(generation: unknown, contentEpoch: unknown): string {
  const g =
    typeof generation === "string" || Number.isSafeInteger(generation)
      ? String(generation)
      : "unknown";
  const e =
    typeof contentEpoch === "string" || Number.isSafeInteger(contentEpoch)
      ? String(contentEpoch)
      : "legacy";
  return `${g.slice(0, 63)}:${e.slice(0, 63)}`;
}

/**
 * `historyCursorBefore` for a positioned window: a bridge pages by absolute
 * position, so the cursor before any row it sent is a cursor for that row's
 * position (`cursorAt`). Positions are indexed on first use only.
 */
export function positionedCursorBefore(
  messages: readonly unknown[],
  startIndex: number,
  cursorAt: (position: number) => string | undefined,
): (messageId: string) => string | undefined {
  let positions: Map<string, number> | undefined;
  return (messageId) => {
    if (!positions) {
      positions = new Map();
      messages.forEach((message, index) => {
        const id = (message as { id?: unknown } | null)?.id;
        if (typeof id === "string" && !positions!.has(id)) positions!.set(id, startIndex + index);
      });
    }
    const position = positions.get(messageId);
    return position === undefined ? undefined : cursorAt(position);
  };
}

type SummaryValue = Extract<
  ReturnType<typeof parseBridgeTranscriptSummaryUpdate>,
  { status: "snapshot" }
>["value"];

/**
 * Cursors naming positions in a paged window. Every bridge pages through the
 * shared helper, so a position is named from the snapshot's own generation
 * and content epoch. That holds when the window starts at the first message
 * and the bridge sent no cursor: a reader whose byte bound dropped leading
 * rows still names the first row it kept (#2285).
 */
function positionCursors(
  value: SummaryValue,
): Pick<ProviderTranscriptSnapshot, "historyCursorBefore" | "historyCursorAtEnd"> {
  const cursorAt = (position: number) =>
    bridgeTranscriptPageCursorFor(value.generation, value.contentEpoch, position);
  const atEnd = cursorAt(value.startIndex + value.messages.length);
  return {
    historyCursorBefore: positionedCursorBefore(value.messages, value.startIndex, cursorAt),
    ...(atEnd ? { historyCursorAtEnd: atEnd } : {}),
  };
}

/**
 * Map a parsed v2 summary snapshot onto the provider-neutral snapshot, the
 * same way the v1 envelope is mapped, plus the representation, the cursor and
 * the revised rows from before the window.
 */
function summarySnapshot(
  update: Extract<ReturnType<typeof parseBridgeTranscriptSummaryUpdate>, { status: "snapshot" }>,
): ProviderTranscriptSnapshot {
  const value = update.value;
  const window = value.messageWindow;
  const historyCursor =
    value.capabilities.pages && value.historyCursor ? value.historyCursor : undefined;
  return {
    messages: value.messages,
    ...(window.omittedParts ? { omittedParts: window.omittedParts } : {}),
    ...(window.truncationReason === "bytes" && window.omittedMessages
      ? { byteOmittedMessages: window.omittedMessages }
      : {}),
    historyStartIndex: value.startIndex,
    sourceToken: update.token,
    complete: value.complete,
    ...(value.title ? { title: value.title } : {}),
    ...(value.revision === undefined ? {} : { revision: value.revision }),
    generation: value.generation,
    historyEpoch: historyEpoch(value.generation, value.contentEpoch),
    freshness: value.freshness,
    representation: "summary",
    historyPageable: value.capabilities.pages,
    ...(historyCursor ? { historyCursor } : {}),
    ...(value.capabilities.pages ? positionCursors(value) : {}),
    ...(value.historyReconciliationToken
      ? { historyReconciliationToken: value.historyReconciliationToken }
      : {}),
    ...(value.revisedMessages ? { revisedMessages: value.revisedMessages } : {}),
  };
}

/**
 * Read `/transcript?version=2`. Returns `undefined` when the bridge answered
 * v1 instead — with that body, so the caller can use it without re-reading.
 */
export async function readHttpBridgeSummaryTranscript(
  input: ReadInput & {
    options: { limit: number; targetBytes: number; knownSourceToken?: string };
  },
): Promise<
  | {
      kind: "summary";
      result: ProviderTranscriptSnapshot | { unchanged: true; sourceToken: string };
    }
  | { kind: "v1"; response: Response; body: Record<string, unknown> | null | undefined }
> {
  const query = new URLSearchParams({
    version: "2",
    limit: String(input.options.limit),
    targetBytes: String(input.options.targetBytes),
  });
  if (input.options.knownSourceToken) query.set("knownToken", input.options.knownSourceToken);
  const response = await bridgeFetch(
    input.connection,
    `/session/${encodeURIComponent(input.sessionId)}/transcript?${query.toString()}`,
    {},
    input.fetchImpl,
  );
  if (response.status === 404 || response.status === 405) {
    return { kind: "v1", response, body: undefined };
  }
  assertOk(response, `${input.agent} progressive transcript read`);
  const body = asRecord(
    await boundedJson(response, `${input.agent} progressive transcript read`, {
      remaining: TRANSCRIPT_RESPONSE_MAX_BYTES,
    }),
  );
  if (body?.version !== 2) return { kind: "v1", response, body };
  const update = parseBridgeTranscriptSummaryUpdate(body);
  if (!update) {
    throw new ProviderUnavailableError(`${input.agent} returned a malformed transcript summary`);
  }
  return update.status === "unchanged"
    ? { kind: "summary", result: { unchanged: true, sourceToken: update.token } }
    : { kind: "summary", result: summarySnapshot(update) };
}

/** Older bridges return 404/405 for the optional range route. */
export async function readHttpBridgeTranscriptOutput(
  input: ReadInput & { locator: string; request: ToolOutputReadRequest },
): Promise<NativeAgentToolOutputRead | undefined> {
  const { request } = input;
  const limit = clampToolOutputLimit(request.limit);
  const query = new URLSearchParams({
    locator: input.locator,
    mode: request.mode,
    limit: String(limit),
  });
  if (request.cursor !== undefined) query.set("cursor", String(request.cursor));
  if (request.anchor !== undefined) query.set("anchor", request.anchor);
  const response = await bridgeFetch(
    input.connection,
    `/session/${encodeURIComponent(input.sessionId)}/transcript/output?${query}`,
    {},
    input.fetchImpl,
  );
  if (response.status === 404 || response.status === 405) {
    void response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  assertOk(response, `${input.agent} transcript output read`);
  const body = asRecord(
    await boundedJson(response, `${input.agent} transcript output read`, {
      remaining: 6 * (limit + TOOL_OUTPUT_ERROR_MAX_BYTES) + 1024,
    }),
  );
  if (body?.status === "missing" || body?.status === "expired") return { status: body.status };
  if (
    body?.status === "ok" &&
    typeof body.text === "string" &&
    typeof body.start === "number" &&
    Number.isSafeInteger(body.start) &&
    body.start >= 0 &&
    typeof body.end === "number" &&
    Number.isSafeInteger(body.end) &&
    typeof body.totalBytes === "number" &&
    Number.isSafeInteger(body.totalBytes) &&
    body.start <= body.end &&
    body.end <= body.totalBytes &&
    body.end - body.start === Buffer.byteLength(body.text) &&
    body.end - body.start <= limit &&
    typeof body.startAnchor === "string" &&
    body.startAnchor.length <= 32 &&
    typeof body.endAnchor === "string" &&
    body.endAnchor.length <= 32 &&
    (body.toolError === undefined ||
      (typeof body.toolError === "string" &&
        Buffer.byteLength(body.toolError) <= TOOL_OUTPUT_ERROR_MAX_BYTES + 3))
  ) {
    return {
      status: "ok",
      complete: false,
      text: body.text,
      start: body.start,
      end: body.end,
      totalBytes: body.totalBytes,
      truncatedBefore: body.start > 0,
      startAnchor: body.startAnchor,
      endAnchor: body.endAnchor,
      ...(body.reset === true ? { reset: true } : {}),
      ...(body.toolError === undefined ? {} : { toolError: body.toolError }),
    };
  }
  throw new ProviderUnavailableError(`${input.agent} returned malformed transcript output`);
}

/** `undefined` means this bridge has no detail route. */
export async function readHttpBridgeTranscriptDetail(
  input: ReadInput & { locator: string },
): Promise<ProviderTranscriptDetail | undefined> {
  const query = new URLSearchParams({ locator: input.locator });
  const response = await bridgeFetch(
    input.connection,
    `/session/${encodeURIComponent(input.sessionId)}/transcript/detail?${query.toString()}`,
    {},
    input.fetchImpl,
  );
  if (response.status === 404 || response.status === 405) return undefined;
  assertOk(response, `${input.agent} transcript detail read`);
  const parsed = parseBridgeTranscriptDetailResponse(
    await boundedJson(response, `${input.agent} transcript detail read`, {
      remaining: DETAIL_RESPONSE_MAX_BYTES,
    }),
  );
  if (!parsed) {
    throw new ProviderUnavailableError(`${input.agent} returned a malformed transcript detail`);
  }
  if (parsed.status === "ok") return { status: "ok", detail: parsed.detail };
  // A locator this backend minted from the bridge's own summary cannot be
  // malformed unless something between them is; that is not "missing".
  if (parsed.status === "invalid") {
    throw new ProviderUnavailableError(`${input.agent} rejected a transcript detail locator`);
  }
  return { status: parsed.status };
}

/** `undefined` means this bridge has no page route. */
export async function readHttpBridgeTranscriptPage(
  input: ReadInput & { cursor: string; limit: number; targetBytes: number },
): Promise<ProviderTranscriptPage | undefined> {
  const query = new URLSearchParams({
    cursor: input.cursor,
    limit: String(input.limit),
    targetBytes: String(input.targetBytes),
  });
  const response = await bridgeFetch(
    input.connection,
    `/session/${encodeURIComponent(input.sessionId)}/transcript/page?${query.toString()}`,
    {},
    input.fetchImpl,
  );
  if (response.status === 404 || response.status === 405) return undefined;
  assertOk(response, `${input.agent} transcript page read`);
  const parsed = parseBridgeTranscriptPageResponse(
    await boundedJson(response, `${input.agent} transcript page read`, {
      remaining: PAGE_RESPONSE_MAX_BYTES,
    }),
    input.cursor,
  );
  if (!parsed) {
    throw new ProviderUnavailableError(`${input.agent} returned a malformed transcript page`);
  }
  if (parsed.status !== "page") return { status: "expired" };
  return {
    status: "page",
    messages: parsed.messages,
    historyStartIndex: parsed.startIndex,
    ...(parsed.nextCursor ? { historyCursor: parsed.nextCursor } : {}),
    complete: parsed.complete,
    truncated: parsed.truncated,
    historyEpoch: historyEpoch(parsed.generation, parsed.contentEpoch),
    representation: "summary",
  };
}
