import * as Schema from "effect/Schema";
import { defineCommand } from "../../command.js";
import { OperationStatusSchema } from "../../operation-status.js";
import { systemDomain } from "./domain.js";

/** How many machines one fleet batch may name, and their identities' total length. */
export const FLEET_UPDATE_LIMITS = Object.freeze({ maxTargets: 32, maxIdCharacters: 2000 });

/** Why a selection cannot be one fleet batch, or null when it can. */
export function fleetSelectionProblem(nodeIds: readonly string[]): string | null {
  if (nodeIds.length === 0) return "Select at least one machine.";
  if (nodeIds.length > FLEET_UPDATE_LIMITS.maxTargets)
    return `Select at most ${FLEET_UPDATE_LIMITS.maxTargets} machines in one update.`;
  if (nodeIds.join("").length > FLEET_UPDATE_LIMITS.maxIdCharacters)
    return "Too many machines for one update. Select fewer machines.";
  return null;
}

const policy = {
  drain: Schema.Literals(["now", "when-idle"]),
  maxWaitSeconds: Schema.Finite,
};
const target = Schema.Struct({
  nodeId: Schema.String,
  state: Schema.Literals([
    "queued",
    "checking",
    "submitting",
    "accepted",
    "current",
    "busy",
    "unsupported",
    "offline",
    "timeout",
    "failed",
    "unknown",
    "succeeded",
    "cancelled",
    "postponed",
  ]),
  observedRevision: Schema.optionalKey(Schema.Finite),
  /** The host job this batch's request created, once a receipt names it. */
  jobId: Schema.optionalKey(Schema.String),
  /** When the command node settled this target, as an ISO timestamp. */
  settledAt: Schema.optionalKey(Schema.String),
});
export type FleetTarget = typeof target.Type;
export const getFleetUpdateCommand = defineCommand({
  domain: systemDomain,
  name: "get_fleet_update",
  since: 2,
  access: "admin",
  read: true,
  args: Schema.Struct({ requestId: Schema.optionalKey(Schema.String) }),
  result: Schema.Struct({
    installationId: Schema.String,
    namespace: Schema.String,
    operation: Schema.NullOr(
      Schema.Struct({
        ...OperationStatusSchema.fields,
        ...policy,
        actions: Schema.Array(Schema.Literals(["refresh", "review"])),
        targets: Schema.Array(target),
      }),
    ),
  }),
  critical: [],
});
export type FleetSnapshot = typeof getFleetUpdateCommand.result.Type;
export const startFleetUpdateCommand = defineCommand({
  domain: systemDomain,
  name: "start_fleet_update",
  since: 2,
  access: "admin",
  read: false,
  args: Schema.Struct({
    installationId: Schema.String,
    namespace: Schema.String,
    requestId: Schema.String,
    nodeIds: Schema.Array(Schema.String),
    ...policy,
  }),
  result: Schema.String,
  critical: ["installationId", "namespace", "requestId", "nodeIds", "drain", "maxWaitSeconds"],
});
