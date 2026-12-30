import { notStarted } from "./ticket-admission-copies.js";

/**
 * How long a coordinator tool waits for work it starts on another machine
 * before it answers what it knows. The agent CLIs drop a silent MCP call on
 * their own limit (Claude Code after 60 s, as "The operation timed out."), and
 * the coordinator then learns nothing, so this must stay well below that limit.
 * It is not a budget for the work: that carries on, and a repeat finds it.
 */
export const REMOTE_ANSWER_MS = 45_000;

/** What a coordinator does about a start or restart whose answer never came. */
export const CHECK_WITH_SAME_REQUEST =
  "The work may have started there. To check, repeat this exact call with the same requestId: it answers what the first attempt started and never starts it twice. Do not use a new requestId.";

/** A lost answer to a request that may have acted, with what to do about it. */
export const startUnknown = (message: string) =>
  Object.assign(new Error(`${message} ${CHECK_WITH_SAME_REQUEST}`), { code: "outcome-unknown" });

/**
 * One tool call that starts work on another machine, and what it can say when
 * its caller cannot wait any longer (`signal`).
 *
 * Until {@link send} the request is still here: giving up then also stops it
 * from being sent, so nothing starts later behind the coordinator's back. Once
 * sent it cannot be taken back, and it runs to its answer in the background so
 * its receipt and associations are still completed.
 */
export class RemoteAnswer {
  private sent = false;
  private abandoned = false;

  constructor(
    private readonly nodeName: string,
    private readonly signal: AbortSignal | undefined,
  ) {}

  /** Call immediately before the request leaves; refuses one nobody waits for. */
  send(): void {
    if (this.abandoned) throw notStarted(new Error(this.unsentMessage()));
    this.sent = true;
  }

  /** `work`'s own answer, or what is known when the caller has to be answered first. */
  async wait<T>(work: Promise<T>): Promise<T> {
    const signal = this.signal;
    if (!signal) return work;
    let onAbort = () => {};
    const expired = new Promise<never>((_, reject) => {
      onAbort = () => {
        if (this.sent) {
          reject(startUnknown(`${this.nodeName} did not answer in time.`));
          return;
        }
        this.abandoned = true;
        reject(notStarted(new Error(this.unsentMessage())));
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      // The race also handles a later rejection of the side that lost.
      return await Promise.race([work, expired]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  private unsentMessage(): string {
    // The reads before a build include other machines' copies of its ticket, so
    // the one that kept this call waiting need not be the one it names.
    return `${this.nodeName} was sent no request to start work, and none will be sent later: the checks before it did not finish in time. That machine, or another connected one the checks read, may be slow or unreachable. An earlier call with this requestId may have started the work, so repeat this exact call with the same requestId once the machines answer.`;
  }
}
