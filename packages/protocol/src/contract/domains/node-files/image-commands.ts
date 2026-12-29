/**
 * The `node-files` command behind pictures a coordinator shows from another
 * machine: the machine holding the file checks it is a picture, makes a smaller
 * copy when it is too large, and answers that one picture.
 *
 * Browser-safe.
 */
import * as Schema from "effect/Schema";
import { defineCommand } from "../../command.js";
import { nodeFilesDomain } from "./domain.js";

/**
 * One picture of an environment, or of a project's checkout, on this machine.
 * `refused` carries a reason that is safe to show and never what the file
 * holds. An older node answers `unknown-command`.
 */
export const readNodeImageCommand = defineCommand({
  domain: nodeFilesDomain,
  name: "read_node_image",
  since: 1,
  access: "internal",
  read: true,
  args: Schema.Struct({
    /** The project's id on this machine; an environment has to belong to it. */
    projectId: Schema.String,
    /** Omitted: the project's checkout. */
    environmentId: Schema.optionalKey(Schema.String),
    path: Schema.String,
  }),
  result: Schema.Union([
    Schema.Struct({
      status: Schema.Literal("ok"),
      contentBase64: Schema.String,
      /** Said to the coordinator when the picture was reduced. */
      note: Schema.optionalKey(Schema.String),
    }),
    Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
  ]),
  critical: [],
});
