import * as Schema from "effect/Schema";

/**
 * How Orkestrator is set up on one machine: the setup part of
 * `get_node_diagnostics` (docs/architecture/command-nodes.md, "Read a
 * machine's logs and diagnostics").
 *
 * `null` means this read could not find out, and `unknown` names every such
 * part. States travel as plain strings, so a newer leaf's extra state reaches
 * an older command node instead of failing the whole answer.
 */
const textOrNull = Schema.NullOr(Schema.String);
const booleanOrNull = Schema.NullOr(Schema.Boolean);

/** How the backend was started: who restarts it follows from this. */
export type NodeRunKind = "desktop" | "service" | "portable" | "manual";
/** `managed` is Orkestrator's own copy; `built-in` needs no separate tool. */
export type NodeToolState = "managed" | "path" | "missing" | "built-in" | "unknown";
/** `working` only after the provider accepted the login in a real request. */
export type NodeSignInState = "working" | "expired" | "signed-out" | "not-checked" | "unknown";
export type NodeImageState =
  "ready" | "outdated" | "incompatible" | "missing" | "no-docker" | "unknown";

const toolSchema = Schema.Struct({
  state: Schema.String,
  /** Of a managed copy. A copy on PATH is not run to ask for its version. */
  version: textOrNull,
  /** What this Orkestrator release installs. */
  pinnedVersion: textOrNull,
});

const signInSchema = Schema.Struct({
  state: Schema.String,
  /** When the state was established; null when nothing was checked. */
  checkedAt: textOrNull,
  note: Schema.optionalKey(Schema.String),
});

export const nodeSetupSchema = Schema.Struct({
  run: Schema.Struct({
    kind: textOrNull,
    /** The systemd unit or launchd label of a service. */
    unit: textOrNull,
    startedAt: textOrNull,
    /** How to restart Orkestrator on that machine. */
    restart: textOrNull,
  }),
  providers: Schema.NullOr(
    Schema.Array(
      Schema.Struct({ platform: Schema.String, tool: toolSchema, signIn: signInSchema }),
    ),
  ),
  github: Schema.Struct({
    /** `gh`: the GitHub CLI's login. `token`: the access token from Settings. */
    credential: textOrNull,
    tool: toolSchema,
    signIn: signInSchema,
  }),
  /** The running or last task of each kind, and the running or last update. */
  tasks: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        kind: Schema.String,
        state: Schema.String,
        stage: textOrNull,
        /** The cause in fixed wording, never the command's own output. */
        error: textOrNull,
        version: textOrNull,
        startedAt: Schema.String,
        completedAt: textOrNull,
        needsRestart: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
  image: Schema.Struct({
    state: Schema.String,
    name: textOrNull,
    builtForVersion: textOrNull,
    olderThanBackend: booleanOrNull,
    /** Environments whose container still runs an older image. */
    outdatedEnvironments: Schema.NullOr(Schema.Number),
  }),
  restartInterrupts: Schema.NullOr(
    Schema.Struct({
      workingAgents: Schema.Number,
      waitingAgents: Schema.Number,
      unknownAgents: Schema.Number,
      activePipelines: Schema.Number,
      /** Shells on the machine itself; they end with the backend. */
      hostShellsEnded: Schema.Number,
      /** Shells in containers; they keep running, only their tab's connection ends. */
      containerShellsDetached: Schema.Number,
      hostServers: Schema.Number,
    }),
  ),
  unknown: Schema.Array(Schema.String),
});
export type NodeSetup = typeof nodeSetupSchema.Type;
export type NodeSetupSignIn = typeof signInSchema.Type;
export type NodeSetupTool = typeof toolSchema.Type;
