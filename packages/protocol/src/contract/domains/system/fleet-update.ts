import * as Schema from "effect/Schema";
import { defineCommand } from "../../command.js";
import { OperationStatusSchema } from "../../operation-status.js";
import { systemDomain } from "./domain.js";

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
