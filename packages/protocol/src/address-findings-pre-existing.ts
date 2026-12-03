/**
 * What Address Findings does with a recorded validation failure that already
 * fails on the base branch (the validation report labels it `pre-existing`).
 *
 * - `excuse`: it leaves the failure, citing its evidence.
 * - `repair` (the setting's default since 2026-12-03): it tries to repair the
 *   failure too, in its own commit, apart from the branch's own fixes, and
 *   leaves it with its evidence when it cannot.
 *
 * The user chooses with the global `addressFindingsRepairsPreExisting` switch
 * (Settings → Review), on unless explicitly `false`. Each Address Findings run
 * records the choice in force when it started (a pipeline's Address session,
 * a Multi Review record's backend metadata, a graph activation), so its
 * prompt can be reproduced and a setting changed mid-review does not change a
 * run already under way. A record without the field is `excuse`: runs
 * recorded before the default changed wrote nothing for that policy.
 *
 * Browser-safe. See `docs/architecture/review-preparation.md`.
 */

export const ADDRESS_FINDINGS_PRE_EXISTING_FAILURE_POLICIES = ["excuse", "repair"] as const;

export type AddressFindingsPreExistingFailurePolicy =
  (typeof ADDRESS_FINDINGS_PRE_EXISTING_FAILURE_POLICIES)[number];

/** The policy a run record without the field holds (see the module comment). */
export const DEFAULT_ADDRESS_FINDINGS_PRE_EXISTING_FAILURE_POLICY: AddressFindingsPreExistingFailurePolicy =
  "excuse";

/** The policy a global config without the setting gives a new run. */
export const DEFAULT_ADDRESS_FINDINGS_PRE_EXISTING_SETTING_POLICY: AddressFindingsPreExistingFailurePolicy =
  "repair";

export function isAddressFindingsPreExistingFailurePolicy(
  value: unknown,
): value is AddressFindingsPreExistingFailurePolicy {
  return value === "excuse" || value === "repair";
}

/**
 * The policy a new Address Findings run takes from the global settings. Only
 * an explicit `false` excuses: a missing field (a config that never changed
 * the switch) and anything malformed is the default, `repair`.
 */
export function addressFindingsPreExistingFailurePolicy(
  global: { addressFindingsRepairsPreExisting?: unknown } | null | undefined,
): AddressFindingsPreExistingFailurePolicy {
  if (global?.addressFindingsRepairsPreExisting === false) return "excuse";
  if (global?.addressFindingsRepairsPreExisting === true) return "repair";
  return DEFAULT_ADDRESS_FINDINGS_PRE_EXISTING_SETTING_POLICY;
}

/**
 * The switch's effective value, for a response that shows it: a client reads
 * the value it is given rather than knowing this backend's default, so an
 * older client and an older backend each still show what the backend does.
 */
export function addressFindingsRepairsPreExistingEnabled(
  global: { addressFindingsRepairsPreExisting?: unknown } | null | undefined,
): boolean {
  return addressFindingsPreExistingFailurePolicy(global) === "repair";
}

/** A recorded policy, with a missing or unreadable one read as the default. */
export function recordedAddressFindingsPreExistingFailurePolicy(
  value: unknown,
): AddressFindingsPreExistingFailurePolicy {
  return isAddressFindingsPreExistingFailurePolicy(value)
    ? value
    : DEFAULT_ADDRESS_FINDINGS_PRE_EXISTING_FAILURE_POLICY;
}
