/**
 * What a coordinator conversation stores about merges the user asked for.
 * Types only, and apart from `coordinator.ts`, which the renderer loads at
 * startup.
 */

/**
 * One pull request the user asked to merge under Authorized merge "On request"
 * (docs/architecture/coordinator.md, "GitHub"). Only a message the user sent
 * writes one; everything else can only end it.
 */
export interface CoordinatorMergeRequest {
  url: string;
  /**
   * When the user asked: the `lastTurnStartedAt` of the turn that did, or when
   * they sent the message, if that was before the turn that carries it or into
   * a running one (`turnStartedAt`). No two messages share one.
   */
  requestedAt: string;
  /** The `lastTurnStartedAt` of the turn it ends with, when that is another time. */
  turnStartedAt?: string;
  /**
   * Requests of earlier messages that this one's message names before it, which
   * have to be tried first.
   */
  after?: { url: string; requestedAt: string }[];
  /** The commit it covers: the one when asked, or Orkestrator's own update of it. */
  headSha: string;
  baseBranch: string;
  /**
   * The project's On request period it was made in. It counts in no other one,
   * so turning the setting off and on again never brings it back. Absent until
   * the setting has once been turned off.
   */
  epoch?: string;
  /** Orkestrator postponed the merge for affected tests, so it outlives that turn. */
  waiting?: true;
}

/** Why a message of the user does not permit a merge: of one pull request, or of any. */
export interface CoordinatorMergeRefusal {
  url?: string;
  reason: string;
}

/**
 * A merge instruction the user sent into a running turn or that waited in the
 * queue, with what it covered when they sent it. It permits nothing by itself:
 * delivering the message makes the request (`coordinator/sent-merges.ts`).
 */
export interface CoordinatorSentMerge {
  /** Tells this sending from every other, so that no late answer reaches another one. */
  revision: string;
  /** Every request id the message may be delivered under. */
  requestIds: string[];
  /** SHA-256 of the message's own text, so an edited message is another one. */
  textDigest: string;
  /** A file was beside it, so it permits nothing. */
  attachments?: true;
  sentAt: string;
  /** As `CoordinatorMergeRequest.epoch`, when it was sent. */
  epoch?: string;
  /** The pull requests it is about, in its order. */
  urls: string[];
  /** What the agent is told beside the message. */
  note: string;
  /** It went out with a steer, and a repeated send has to be the same. */
  offered?: true;
  /** What it permits. Absent until GitHub answered. */
  answer?: {
    requests: { url: string; headSha: string; baseBranch: string }[];
    note: string;
    refused: CoordinatorMergeRefusal[];
  };
  /**
   * The running turn it was steered into. Delivered there, it counts in no
   * other. `ended`: Orkestrator restarted since, so it does not count there.
   */
  turn?: {
    sessionKey: string;
    requestId: string;
    runId: string;
    startedAt: string;
    ended?: true;
  };
  /** Its requests were made in that turn, which happens once. */
  counted?: true;
  /** Pull requests the user took back before that. */
  withdrawn?: string[];
}
