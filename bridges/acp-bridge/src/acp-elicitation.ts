/**
 * Elicitation cards: an agent asking the person for form input or to open a
 * link, parked as the shared `mcp-form` / `mcp-url` interaction.
 *
 * Two wires reach them. Grok forwards its MCP servers' requests as
 * `_x.ai/mcp/elicit` and reads an answer tagged by `outcome`
 * (`parkGrokElicitation` in `acp-session.ts`). Standard ACP `elicitation/create`
 * (stable since schema 1.2x, offered through `clientCapabilities.elicitation`)
 * reads one tagged by `action` (`parkStandardElicitation` here). A parked card
 * always holds the `outcome` form, which every route, expiry and close path
 * already answers (`accept` with `content`, `decline`, `cancel`); `wire` turns
 * it into the agent's own shape. Nothing but a person's explicit answer ever
 * accepts: expiry, Stop, close and a replaced child all answer `cancel`.
 */
import { randomBytes } from "node:crypto";
import { AGENT_INTERACTION_LIMITS } from "@orkestrator/protocol/agent-interactions";
import { isSupportedMcpForm } from "@orkestrator/protocol/mcp-elicitation-form";
import {
  isObject,
  providerConfig,
  type AcpProcess,
  type JsonObject,
  type SessionState,
} from "./acp-context.js";
import { syncPromptTurnClock } from "./acp-prompt-clock.js";
import { schedulePersist } from "./acp-persist-writer.js";
import { markSessionChanged } from "./acp-state-revision.js";
import { parkedDeadline, turnHoldLimit } from "./acp-parked-deadline.js";

/** What the person answered, in the shape the parked card holds. */
export type ElicitationOutcome = JsonObject & {
  outcome?: unknown;
  content?: unknown;
};

export interface ElicitationCard {
  /** The interaction id, unique among the session's parked requests. */
  id: string;
  serverName: string;
  message: string;
  mode: unknown;
  url?: unknown;
  requestedSchema?: unknown;
}

/** Notice method the card's decline is recorded under. */
const NOTICE_METHOD = {
  grok: "mcp/elicit",
  standard: "elicitation/create",
} as const;

/**
 * Park one elicitation, or decline it on the spot with a notice when the card
 * cannot render it faithfully (a form the shared card cannot collect, a link
 * that is not http(s)).
 */
export function parkElicitationCard(
  state: SessionState,
  child: AcpProcess,
  requestId: number,
  card: ElicitationCard,
  wire: (outcome: ElicitationOutcome) => JsonObject,
  {
    noticeMethod = NOTICE_METHOD.grok,
    allowChoices = false,
  }: {
    noticeMethod?: string;
    allowChoices?: boolean;
  } = {},
): void {
  const message = card.message.slice(0, AGENT_INTERACTION_LIMITS.maxTextLength);
  const url = card.mode === "url" ? elicitationWebLink(card.url) : undefined;
  const schema =
    card.mode === "form" && isObject(card.requestedSchema) ? card.requestedSchema : undefined;
  const collectable =
    url !== undefined ||
    (schema !== undefined &&
      Buffer.byteLength(JSON.stringify(schema)) <= AGENT_INTERACTION_LIMITS.maxTextLength &&
      isSupportedMcpForm(schema, { allowChoices }));
  if (!collectable) {
    state.health.recordNotice({
      method: noticeMethod,
      severity: "warning",
      message: `${card.serverName} asked for input this tab cannot collect, so it was declined.`,
    });
    markSessionChanged(state);
    child.respond(requestId, wire({ outcome: "decline" }));
    return;
  }

  state.interactions.get(card.id)?.respond({ outcome: "cancel" });
  const requestedAt = Date.now();
  const promptSequence = state.promptSequence;
  const finish = (result: JsonObject) => {
    const interaction = state.interactions.get(card.id);
    if (!interaction) return;
    interaction.deadline.settle();
    state.interactions.delete(card.id);
    syncPromptTurnClock(state);
    child.respond(requestId, wire(result));
    markSessionChanged(state);
    schedulePersist();
  };
  const expire = () => {
    if (state.promptSequence === promptSequence) {
      state.expiredRequestPromptSequence = promptSequence;
    }
    finish({ outcome: "cancel" });
  };
  const deadline = parkedDeadline(state, requestedAt, () => turnHoldLimit(state), expire);
  const common = {
    id: card.id,
    serverName: card.serverName,
    message,
    requestedAt,
    respond: finish,
    deadline,
  };
  state.interactions.set(
    card.id,
    url !== undefined
      ? { ...common, kind: "mcp-url", url }
      : { ...common, kind: "mcp-form", schema: schema! },
  );
  markSessionChanged(state);
  schedulePersist();
}

export function elicitationWebLink(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > AGENT_INTERACTION_LIMITS.maxTextLength) {
    return undefined;
  }
  try {
    const { protocol } = new URL(value);
    return protocol === "https:" || protocol === "http:" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** A card's held answer as standard ACP `CreateElicitationResponse`. */
export function standardElicitationAnswer(result: ElicitationOutcome): JsonObject {
  if (result.outcome === "accept") {
    return isObject(result.content)
      ? { action: "accept", content: result.content }
      : { action: "accept" };
  }
  return { action: result.outcome === "decline" ? "decline" : "cancel" };
}

const STANDARD_CARD_PREFIX = "elicitation:";

/** The card id of a url-mode elicitation, which `elicitation/complete` names. */
function urlCardId(elicitationId: string): string {
  return `${STANDARD_CARD_PREFIX}url:${elicitationId}`;
}

/**
 * Standard ACP `elicitation/create`. The caller has re-addressed a known
 * child's request to this session (`adoptChildSessionRequest`). A request for
 * another session, one over the pending bound, or a mode this card has no form
 * for is answered `cancel` or `decline`, never left hanging.
 */
export function parkStandardElicitation(
  state: SessionState,
  child: AcpProcess,
  requestId: number,
  params: JsonObject,
  providerId = providerConfig.id,
): void {
  const cancel = () => child.respond(requestId, { action: "cancel" });
  // Request-scoped (no `sessionId`) elicitations come from this session's own
  // child, which serves only this session.
  if (typeof params.sessionId === "string" && params.sessionId !== state.acpSessionId) {
    cancel();
    return;
  }
  const elicitationId =
    typeof params.elicitationId === "string" &&
    params.elicitationId.length > 0 &&
    params.elicitationId.length <= AGENT_INTERACTION_LIMITS.maxIdLength - 32
      ? params.elicitationId
      : undefined;
  if (params.mode === "url" && !elicitationId) {
    child.respond(requestId, { action: "decline" });
    return;
  }
  const id = elicitationId
    ? urlCardId(elicitationId)
    : `${STANDARD_CARD_PREFIX}${randomBytes(9).toString("hex")}`;
  if (
    state.interactions.size >= AGENT_INTERACTION_LIMITS.maxPendingRequests &&
    !state.interactions.has(id)
  ) {
    cancel();
    return;
  }
  parkElicitationCard(
    state,
    child,
    requestId,
    {
      id,
      serverName: "The agent",
      message: typeof params.message === "string" ? params.message : "",
      mode: params.mode,
      url: params.url,
      requestedSchema: params.requestedSchema,
    },
    standardElicitationAnswer,
    { noticeMethod: NOTICE_METHOD.standard, allowChoices: providerId === "antigravity" },
  );
}

/**
 * `elicitation/complete`: the agent says the url-mode interaction finished on
 * its own. A card still parked for it is answered `cancel` and withdrawn,
 * since nobody accepted it here.
 */
export function completeStandardElicitation(state: SessionState, params: JsonObject): void {
  if (typeof params.elicitationId !== "string") return;
  const parked = state.interactions.get(urlCardId(params.elicitationId));
  if (parked?.kind !== "mcp-url") return;
  parked.respond({ outcome: "cancel" });
}
