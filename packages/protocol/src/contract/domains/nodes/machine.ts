import * as Schema from "effect/Schema";

/**
 * What a machine can run, how its disks do and what keeps it busy: the machine
 * part of `get_node_diagnostics` (docs/architecture/command-nodes.md, "What a
 * machine can run and what keeps it busy"). `null` is not known, never zero.
 */
const textOrNull = Schema.NullOr(Schema.String);
const numberOrNull = Schema.NullOr(Schema.Number);

export type PrerequisiteState = "present" | "missing" | "unknown";

const prerequisiteSchema = Schema.Struct({
  name: Schema.String,
  /** {@link PrerequisiteState}; a string, so that a newer leaf can add one. */
  state: Schema.String,
  version: Schema.optionalKey(Schema.String),
  /** The libraries of a set that were not found. */
  missing: Schema.optionalKey(Schema.Array(Schema.String)),
  note: Schema.optionalKey(Schema.String),
});

const window = { window: Schema.String, coveredSeconds: Schema.Number };

export const machineConditionSchema = Schema.Struct({
  canRun: Schema.Array(prerequisiteSchema),
  disks: Schema.Array(
    Schema.Struct({
      /** `data`, `environments` or both. */
      holds: Schema.Array(Schema.String),
      sizeBytes: numberOrNull,
      freeBytes: numberOrNull,
      activity: Schema.Array(
        Schema.Struct({
          ...window,
          /** Share of the time the disk had work. */
          busyPercent: numberOrNull,
          /** How long one write took, on average. */
          writeMs: numberOrNull,
        }),
      ),
    }),
  ),
  /** Of Orkestrator's own backend there. */
  pauses: Schema.Array(
    Schema.Struct({ ...window, longestPauseMs: numberOrNull, longestWriteMs: numberOrNull }),
  ),
});
export type MachineCondition = typeof machineConditionSchema.Type;
export type MachinePrerequisite = typeof prerequisiteSchema.Type;
export type MachineDisk = MachineCondition["disks"][number];

const processOwnerSchema = Schema.Struct({
  /** `environment`, `test-profile` or `orkestrator` (Orkestrator itself). */
  kind: Schema.String,
  id: textOrNull,
  name: textOrNull,
  /** `exists`, `gone`, or `not-recorded`: its folder is there, this Orkestrator does not know it. */
  state: Schema.String,
});

export const busyProcessSchema = Schema.Struct({
  name: Schema.String,
  pid: Schema.Number,
  startedAt: textOrNull,
  /** Processor cores it kept busy during the sample; 1 is one whole core. */
  coresUsed: Schema.Number,
  memoryBytes: numberOrNull,
  /** Empty when nothing ties it to Orkestrator. */
  belongsTo: Schema.Array(processOwnerSchema),
});
export type BusyProcess = typeof busyProcessSchema.Type;
export type ProcessOwner = typeof processOwnerSchema.Type;
