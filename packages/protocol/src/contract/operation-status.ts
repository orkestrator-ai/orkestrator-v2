import * as Schema from "effect/Schema";

/** A snapshot, scoped to the backend installation and the authenticated caller. */
export const OperationStatusSchema = Schema.Struct({
  operationId: Schema.String,
  revision: Schema.Finite,
  stage: Schema.String,
  state: Schema.Literals([
    "admitted",
    "running",
    "succeeded",
    "failed",
    "partial",
    "unknown",
    "interrupted",
    "cancelled",
  ]),
});
