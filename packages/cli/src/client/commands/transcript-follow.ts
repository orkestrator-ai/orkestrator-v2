import { createHash } from "node:crypto";
import { PUBLIC_API_LIMITS } from "@orkestrator/protocol/public-api";
import {
  isPublicTranscriptUnchanged,
  type PublicTranscriptMessage,
  type PublicTranscriptPage,
  type PublicTranscriptUnchanged,
} from "@orkestrator/protocol/public-api-resources";
import { CliError } from "../errors.js";
import type { CommandContext } from "../spec.js";
import { observe, ObservationStopped, observationClock } from "../wait.js";

type TranscriptReader = {
  read<T>(action: "session.transcript", input: Record<string, unknown>): Promise<T>;
};

/** Messages remembered for de-duplication before the memory is reset. */
const MAX_REMEMBERED_MESSAGES = 10_000;

/** What the follower printed for a message, so a revision prints it again. */
function messageDigest(message: PublicTranscriptMessage): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        message.role,
        message.createdAt,
        message.text,
        message.textTruncated,
        message.parts,
      ]),
    )
    .digest("base64url")
    .slice(0, 16);
}

/**
 * `session transcript --follow`: polls the newest page on the shared
 * observation backoff and prints each message when it first appears and again
 * whenever it is revised (`revised: true`).
 *
 * It sends `knownToken` once it holds a token, so an unchanged transcript
 * costs no page, and `after` once a page has carried an `afterCursor`, so a
 * changed one costs only its new and revised rows. A backend that issues no
 * `afterCursor` is read by the whole window as before; one that refuses
 * `after` (an older leaf behind `--node`) makes the follower drop it and read
 * the window again at once.
 */
export async function followTranscript(
  context: CommandContext,
  session: TranscriptReader,
  input: Record<string, unknown>,
  timeoutMs: number,
): Promise<number> {
  const printed = new Map<string, string>();
  let lastToken: string | null = null;
  let afterCursor: string | null = null;
  let afterRefused = false;
  let emitted = 0;
  const emit = (record: Record<string, unknown>) => {
    if (context.global.output === "jsonl") context.io.stdout(`${JSON.stringify(record)}\n`);
    else if (context.global.output === "human" && record.type === "message") {
      const message = record.message as PublicTranscriptMessage;
      context.io.stdout(`[${message.role}]${record.revised ? " (revised)" : ""} ${message.text}\n`);
    }
  };
  const read = async (): Promise<PublicTranscriptPage | PublicTranscriptUnchanged> => {
    const base = {
      ...input,
      limit: PUBLIC_API_LIMITS.transcriptMaxMessages,
      ...(lastToken !== null ? { knownToken: lastToken } : {}),
    };
    if (afterCursor === null || afterRefused) {
      return session.read<PublicTranscriptPage | PublicTranscriptUnchanged>(
        "session.transcript",
        base,
      );
    }
    try {
      return await session.read<PublicTranscriptPage | PublicTranscriptUnchanged>(
        "session.transcript",
        { ...base, after: afterCursor },
      );
    } catch (error) {
      if (!(error instanceof CliError) || error.code !== "invalid-input") throw error;
      afterRefused = true;
      afterCursor = null;
      return session.read<PublicTranscriptPage | PublicTranscriptUnchanged>(
        "session.transcript",
        base,
      );
    }
  };
  try {
    await observe<never>(
      async () => {
        const answer = await read();
        if (isPublicTranscriptUnchanged(answer)) return { done: false };
        const page = answer;
        // The same token is the same window: nothing to print.
        if (page.token !== null && page.token === lastToken) return { done: false };
        const lostRows =
          page.delta === "after"
            ? page.truncated
            : // Everything in the window is new: messages between polls may be
              // beyond the window, unless nothing was held and this is the
              // whole history.
              lastToken !== null &&
              page.messages.length > 0 &&
              !page.messages.some((message) => printed.has(message.id)) &&
              (printed.size > 0 || !page.complete);
        if (lostRows) {
          // Say so instead of silently skipping them.
          emit({
            type: "gap",
            reason: "more new messages than one page; read history with --before",
          });
        }
        lastToken = page.token;
        afterCursor = afterRefused ? null : (page.afterCursor ?? null);
        for (const message of page.messages) {
          const digest = messageDigest(message);
          const previous = printed.get(message.id);
          if (previous === digest) continue;
          if (printed.size >= MAX_REMEMBERED_MESSAGES) printed.clear();
          printed.set(message.id, digest);
          emitted += 1;
          emit({
            type: "message",
            sessionId: page.sessionId,
            message,
            ...(previous !== undefined ? { revised: true } : {}),
          });
        }
        return { done: false };
      },
      {
        timeoutMs,
        signal: context.signal,
        ...observationClock(context.io),
      },
    );
  } catch (error) {
    if (!(error instanceof ObservationStopped)) throw error;
  }
  return emitted;
}
