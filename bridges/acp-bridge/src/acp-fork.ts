import {
  HttpError,
  MAX_SESSIONS,
  activeSessionReservations,
  RPC_TIMEOUT_MS,
  isObject,
  provider,
  workingDirectory,
  type AcpProcess,
  type BridgeMessage,
  type SessionState,
} from "./acp-context.js";
import { sessionForkMethods } from "./acp-provider-config.js";
import { withAntigravityEagerMcpServers } from "./antigravity-acp.js";
import { adoptAcpSession, ensureSessionProcess } from "./acp-session.js";

/** One prompt the agent can fork at: `_x.ai/rewind/points`, oldest first. */
export interface ForkPromptPoint {
  promptIndex: number;
  preview: string;
}

/** A compact action sends this text; it takes no prompt index of its own. */
const COMPACT_PROMPT = "/compact";

function normalizedPrompt(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** A preview is the prompt's start, possibly cut short with an ellipsis. */
function previewMatches(prompt: string, preview: string): boolean {
  const start = normalizedPrompt(preview).replace(/(?:…|\.\.\.)$/, "");
  return start.length > 0 && normalizedPrompt(prompt).startsWith(start);
}

/**
 * The prompt whose whole turn ends a fork that keeps everything up to `messageId`.
 *
 * Grok's fork keeps complete turns up to and including `targetPromptIndex`, and
 * quietly clamps an index past the end to a copy of everything, so a wrong index
 * yields a fork that looks right and holds the wrong conversation. Hence nothing
 * here counts rows: the transcript's prompts are aligned with Grok's own list
 * from the newest backwards (older rows may have been trimmed), and any row that
 * does not line up refuses the fork.
 *
 * A compaction squashes history in place: a fork at a point before one still
 * holds what came after it, as a summary. That is refused too. A compaction the
 * agent ran on its own leaves no row, so it cannot be seen here.
 */
export function forkPromptIndex(
  messages: readonly BridgeMessage[],
  messageId: string,
  points: readonly ForkPromptPoint[],
): number {
  const target = messages.findIndex((message) => message.id === messageId);
  if (target < 0) throw new HttpError(422, "That message is not in this session's transcript");
  let point = points.length - 1;
  let answer: number | undefined;
  for (let row = messages.length - 1; row >= 0; row -= 1) {
    const message = messages[row]!;
    if (message.role !== "user") continue;
    const text = normalizedPrompt(message.content);
    // Attachment-only rows have no preview text to align with a rewind point.
    if (!text) continue;
    const candidate = point >= 0 ? points[point] : undefined;
    if (candidate && previewMatches(text, candidate.preview)) {
      point -= 1;
      if (row <= target) {
        answer = candidate.promptIndex;
        break;
      }
      continue;
    }
    if (normalizedPrompt(text) === COMPACT_PROMPT && row > target) {
      throw new HttpError(422, "This session cannot be forked at a point before its compaction");
    }
    // A command the agent ran locally takes no prompt index either.
    if (normalizedPrompt(text).startsWith("/")) continue;
    throw new HttpError(422, "This session cannot be forked at that message");
  }
  if (answer === undefined) throw new HttpError(422, "That message has no prompt to fork at");
  return answer;
}

function parseForkPromptPoints(result: unknown): ForkPromptPoint[] {
  const listed = isObject(result) ? result.rewind_points : undefined;
  if (!Array.isArray(listed)) throw new Error("malformed prompt list");
  return listed.map((candidate) => {
    if (
      !isObject(candidate) ||
      !Number.isSafeInteger(candidate.prompt_index) ||
      typeof candidate.prompt_preview !== "string"
    ) {
      throw new Error("malformed prompt point");
    }
    return {
      promptIndex: candidate.prompt_index as number,
      preview: candidate.prompt_preview,
    };
  });
}

/**
 * Fork a session into a new bridge session.
 *
 * The source keeps its history and its child. The fork is a conversation of its
 * own, so it takes the source's policy but never its per-tab MCP credential: the
 * tab that adopts it sends its own with its first prompt. A read-only session is
 * refused rather than forked into one the review boundary does not cover.
 */
/**
 * Standard `session/fork` copies the whole conversation: session cursors, which
 * would name an earlier point, are not used. A fork at a message is therefore
 * taken only while that message is in the latest turn, where the whole
 * conversation is the same fork (a message mid-turn forks with the rest of its
 * turn, as with Grok).
 */
export function assertForkAtLatestTurn(
  messages: readonly BridgeMessage[],
  messageId: string,
): void {
  const target = messages.findIndex((message) => message.id === messageId);
  if (target < 0) throw new HttpError(422, "That message is not in this session's transcript");
  if (messages.slice(target + 1).some((message) => message.role === "user")) {
    throw new HttpError(422, `${provider} can fork this session only at its latest turn`);
  }
}

export async function forkAcpSession(
  state: SessionState,
  upToMessageId: string | undefined,
  signal: AbortSignal,
): Promise<SessionState> {
  // Grok's extension, or standard `session/fork` where the child advertises
  // `sessionCapabilities.fork` (checked once a child is attached, below).
  const methods = sessionForkMethods(provider);
  if (state.readOnly) throw new HttpError(409, "A read-only session cannot be forked");
  if (state.status === "running" || state.dispatching) {
    throw new HttpError(409, "Session is already running");
  }
  if (!state.acpSessionId) throw new HttpError(409, "This session has nothing to fork yet");

  // Refuse before the vendor creates a conversation. Adoption checks again
  // because another session may claim the available slot while the fork runs.
  if (activeSessionReservations() >= MAX_SESSIONS) {
    throw new HttpError(429, "ACP session limit reached");
  }
  state.dispatching = true;
  let newSessionId: unknown;
  try {
    const child = await ensureSessionProcess(state, signal);
    if (!methods) {
      if (!child.sessionForkSupported) {
        throw new HttpError(422, `${provider} does not support session forks`);
      }
      if (upToMessageId !== undefined) assertForkAtLatestTurn(state.messages, upToMessageId);
      // The fork takes the source's policy but not its per-tab MCP credential.
      const forked = await child.request(
        "session/fork",
        withAntigravityEagerMcpServers(provider, {
          sessionId: state.acpSessionId,
          cwd: workingDirectory,
          additionalDirectories: [],
          mcpServers: child.configuredMcpServers(undefined),
        }),
        RPC_TIMEOUT_MS,
        signal,
      );
      newSessionId = isObject(forked) ? forked.sessionId : undefined;
    } else {
      newSessionId = await forkWithVendorMethods(state, child, methods, upToMessageId, signal);
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    // Fixed text: the agent's own error can name paths on this machine.
    throw new HttpError(502, `${provider} could not fork this session`);
  } finally {
    state.dispatching = false;
  }
  if (typeof newSessionId !== "string" || !newSessionId) {
    throw new HttpError(502, `${provider} returned a malformed fork`);
  }
  try {
    return await adoptAcpSession(newSessionId, signal, undefined, state.policy);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, `${provider} could not load the forked session`);
  }
}

/** Grok's `_x.ai/session/fork`, at the prompt its rewind points name. */
async function forkWithVendorMethods(
  state: SessionState,
  child: AcpProcess,
  methods: { fork: string; promptPoints: string },
  upToMessageId: string | undefined,
  signal: AbortSignal,
): Promise<unknown> {
  let targetPromptIndex: number | undefined;
  if (upToMessageId !== undefined) {
    const points = parseForkPromptPoints(
      await child.request(
        methods.promptPoints,
        { sessionId: state.acpSessionId },
        RPC_TIMEOUT_MS,
        signal,
      ),
    );
    targetPromptIndex = forkPromptIndex(state.messages, upToMessageId, points);
  }
  const forked = await child.request(
    methods.fork,
    {
      sourceSessionId: state.acpSessionId,
      sourceCwd: workingDirectory,
      newCwd: workingDirectory,
      ...(targetPromptIndex === undefined ? {} : { targetPromptIndex }),
    },
    RPC_TIMEOUT_MS,
    signal,
  );
  return isObject(forked) ? forked.newSessionId : undefined;
}
