import type { NativeAgentRecoverableDispatch } from "@orkestrator/protocol/native-agent";
import type { PersistedNativeAgentSession } from "../models.js";

/**
 * How long an unconfirmed dispatch gets to confirm itself before it becomes a
 * choice.
 *
 * The common case is a lost acknowledgement, not a lost message: the provider
 * accepted it and its own journal can prove it on the next projection read.
 * Exposing the recovery card the instant the record exists flashed a banner
 * that then vanished on its own. Inside this window the projection reports
 * `reconciling` and the composer stays locked without an action card; once it
 * elapses the retry/discard choice is surfaced.
 */
const UNCONFIRMED_GRACE_MS = 15_000;

/**
 * How long a `prepared` steer that nothing here is sending may stay
 * `reconciling`. Its record is saved before the provider is asked, so a read
 * during the send always sees it. A send can make several requests, each with
 * its own limit, so its age never ends the wait while this process is still
 * sending it. Once abandoned (the backend stopped mid-send) only Retry or
 * Discard resolves the record. The window outlasts one bridge request
 * (`DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS`; the test holds the two together).
 */
const ABANDONED_STEER_SEND_MS = 35_000;

type ParkedSession = Pick<PersistedNativeAgentSession, "pendingDispatch" | "pendingSteer">;

/**
 * The prompt or steer that holds this session, and whether it is still
 * settling (`reconciling`) or needs the user (`action-required`).
 *
 * `sendingSteerIds` are the steers this process is sending. Take them before
 * loading the session: a send that ends in between then still reads as
 * settling, rather than its `prepared` record reading as abandoned.
 *
 * An unparseable or future-dated timestamp needs the user: a decision they can
 * make beats a record that can never leave the reconciling state. A timestamp
 * ahead of the service clock (a backward clock adjustment between write and
 * read) would otherwise reconcile for as long as the skew lasts.
 */
export function recoverableDispatchOf(
  { pendingDispatch, pendingSteer }: ParkedSession,
  now: number,
  sendingSteerIds: readonly string[],
):
  | (NativeAgentRecoverableDispatch &
      Required<Pick<NativeAgentRecoverableDispatch, "kind" | "status">>)
  | undefined {
  if (pendingDispatch) {
    const { requestId, createdAt } = pendingDispatch;
    return {
      requestId,
      createdAt,
      kind: "prompt",
      status: statusWithin(createdAt, UNCONFIRMED_GRACE_MS, now),
    };
  }
  if (!pendingSteer) return undefined;
  const { requestId, createdAt, state, unconfirmedAt } = pendingSteer;
  return {
    requestId,
    createdAt,
    kind: "steer",
    status:
      state === "prepared"
        ? sendingSteerIds.includes(requestId)
          ? "reconciling"
          : statusWithin(createdAt, ABANDONED_STEER_SEND_MS, now)
        : statusWithin(unconfirmedAt ?? createdAt, UNCONFIRMED_GRACE_MS, now),
  };
}

function statusWithin(
  since: string,
  windowMs: number,
  now: number,
): "reconciling" | "action-required" {
  const started = Date.parse(since);
  if (!Number.isFinite(started) || started > now) return "action-required";
  return now - started >= windowMs ? "action-required" : "reconciling";
}
