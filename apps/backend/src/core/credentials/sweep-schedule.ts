import type { CredentialRecordStore } from "./records.js";

/**
 * When the credential sweep next has work (efficiency L-10). The sweep used to
 * run every 5 s whatever the records held; it is now armed only for this.
 *
 * - Expiry is the one timed event: a pending request and an active grant each
 *   end at a known time, so the sweep is due at the earliest of them. A grant
 *   issued by this process also ends when its monotonic lifetime runs out,
 *   whichever comes first, as `grantUnusableReason` decides.
 * - Work with no due time still polls at `intervalMs`: a running operation (a
 *   cancel requested by another process reaches it only through the sweep),
 *   a vault entry or run directory awaiting cleanup, a connection whose vault
 *   was unavailable, and, for the registry writer, temporary grants and
 *   operations of other processes whose owner may die.
 *
 * Returns `null` when nothing is outstanding: no timer is needed, and the next
 * committed credential write schedules again. Every use still checks expiry
 * itself, so a late sweep never lets an expired grant be used.
 */
export function nextCredentialSweepAt(
  records: CredentialRecordStore,
  input: {
    now: number;
    monotonic: number;
    bootId: string;
    intervalMs: number;
    running: boolean;
    recoversDeadOwners: boolean;
  },
): number | null {
  let due: number | null = null;
  const consider = (at: number) => {
    if (due === null || at < due) due = at;
  };
  for (const request of records.listRequests())
    if (request.state === "pending") consider(request.expiresAt);
  let othersTemporary = false;
  for (const grant of records.listGrants()) {
    if (grant.state !== "active") continue;
    let endsAt = grant.expiresAt;
    if (grant.internal.bootId === input.bootId) {
      const remaining =
        grant.internal.lifetimeMs - (input.monotonic - grant.internal.issuedMonotonicMs);
      endsAt = Math.min(endsAt, input.now + remaining);
    } else if (grant.source.kind === "temporary") {
      othersTemporary = true;
    }
    consider(endsAt);
  }
  const busy =
    input.running ||
    records.listRetiredEntries().length > 0 ||
    records.listRunCleanup().length > 0 ||
    records.listConnections().some((connection) => connection.status === "unavailable") ||
    (input.recoversDeadOwners &&
      (othersTemporary ||
        records
          .listOperations()
          .some(
            (operation) =>
              operation.internal.bootId !== input.bootId &&
              (operation.state === "reserved" || operation.state === "running"),
          )));
  if (busy) consider(input.now + input.intervalMs);
  return due;
}
