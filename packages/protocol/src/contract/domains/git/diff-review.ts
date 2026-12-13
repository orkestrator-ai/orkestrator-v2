import * as Schema from "effect/Schema";
import { MEASUREMENT_SCOPES } from "../../../change-measurements.js";
import { AGENT_PLATFORMS } from "../../../agent-platforms.js";
import { OperationStatusSchema } from "../../operation-status.js";
import { defineCommand } from "../../command.js";
import { gitDomain } from "./domain.js";

const str = Schema.String;
const number = Schema.Finite;
const nullable = Schema.NullOr;
const anchor = Schema.Struct({
  source: Schema.Literals(["live", "historical"]),
  diffIdentityId: str,
  measurementId: str,
  scope: Schema.Literals(MEASUREMENT_SCOPES),
  pathId: str,
  path: str,
  contentKey: nullable(str),
  resourceKey: Schema.optionalKey(str),
  kind: Schema.Literals(["line", "hunk"]),
  side: Schema.Literals(["old", "new"]),
  line: nullable(number),
  hunkHeader: str,
  excerpt: Schema.Array(
    Schema.Struct({
      type: Schema.Literals(["context", "add", "remove", "no-newline"]),
      text: str,
      oldLine: nullable(number),
      newLine: nullable(number),
    }),
  ),
  excerptTruncated: Schema.Boolean,
});
const comment = Schema.Struct({ id: str, anchor, body: str, revision: number, createdAt: number });
const items = Schema.Array(Schema.Struct({ id: str, revision: number }));
const snapshot = Schema.Struct({
  installationId: str,
  revision: number,
  comments: Schema.Array(comment),
  delivery: nullable(
    Schema.Struct({
      ...OperationStatusSchema.fields,
      requestId: str,
      tabId: str,
      items,
      action: Schema.Literals(["refresh", "retry", "none"]),
      error: nullable(str),
    }),
  ),
});
const mutation = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("add"), id: str, body: str, anchor }),
  Schema.Struct({ kind: Schema.Literal("edit"), id: str, revision: number, body: str }),
  Schema.Struct({ kind: Schema.Literal("remove"), id: str, revision: number }),
]);
export type ReviewSnapshot = typeof snapshot.Type;
export type ReviewMutation = typeof mutation.Type;
export type ReviewComment = typeof comment.Type;
export const getDiffReviewCommand = defineCommand({
  domain: gitDomain,
  name: "changes_get_review",
  since: 2,
  access: "workspace",
  read: true,
  args: Schema.Struct({
    environmentId: str,
    knownInstallationId: Schema.optionalKey(str),
    knownRevision: Schema.optionalKey(number),
  }),
  result: nullable(snapshot),
  critical: [],
});
export const updateDiffReviewCommand = defineCommand({
  domain: gitDomain,
  name: "changes_update_review",
  since: 2,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    environmentId: str,
    installationId: str,
    expectedRevision: number,
    mutation,
  }),
  result: snapshot,
  critical: [],
});
export const sendDiffReviewCommand = defineCommand({
  domain: gitDomain,
  name: "changes_send_review",
  since: 2,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    environmentId: str,
    installationId: str,
    expectedRevision: number,
    requestId: str,
    tabId: str,
    platform: Schema.Literals(AGENT_PLATFORMS),
    sessionId: str,
    items,
  }),
  result: snapshot,
  critical: [],
});
