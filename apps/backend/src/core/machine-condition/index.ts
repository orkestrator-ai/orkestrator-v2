// What this machine can run, how its disks do and what keeps it busy: the
// machine part of `get_node_diagnostics` (docs/architecture/command-nodes.md,
// "What a machine can run and what keeps it busy"). Everything here only reads.
import type { BusyProcess, MachineCondition } from "@orkestrator/protocol/contract/domains/nodes";
import {
  longestEventLoopPause,
  type EventLoopPause,
} from "@orkestrator/protocol/event-loop-stall-monitor";

import { DiskReader, MACHINE_WINDOWS, type DiskFolders } from "./disks.js";
import { PrerequisiteReader } from "./prerequisites.js";
import { ProcessOwners, type OwnerSources } from "./process-owners.js";
import { readBusyProcesses } from "./processes.js";
import { remembered, within } from "./remembered.js";

export { namesToLookFor, PREREQUISITES } from "./prerequisites.js";
export type { OwnerSources } from "./process-owners.js";
export {
  needsOfChecks,
  PROJECT_NEEDS_TIMEOUT_MS,
  readProjectMachineNeeds,
} from "./project-needs.js";

export interface MachineConditionSources {
  /** Each is asked for by itself, so that one that fails costs only its own volume. */
  folders: Record<keyof DiskFolders, () => Promise<string>>;
  owners: () => Promise<OwnerSources>;
  /** The longest storage write of the last `windowMs`, null when nothing was written. */
  longestWrite: (windowMs: number) => number | null;
  longestPause?: (windowMs: number) => EventLoopPause | null;
  prerequisites?: Pick<PrerequisiteReader, "read">;
  disks?: Pick<DiskReader, "read" | "sample">;
  busyProcesses?: (owners: ProcessOwners) => Promise<BusyProcess[] | null>;
  /** How long this backend has run; its write times go back no further. */
  uptimeMs?: () => number;
}

/** Longer than any of its parts should take, and shorter than the log read next to it. */
const PROCESSES_TIMEOUT_MS = 8_000;
const KEEP_PROCESSES_MS = 15_000;
const SAMPLE_TIMEOUT_MS = 5_000;
const FOLDER_TIMEOUT_MS = 2_000;

const roundedMs = (ms: number | null | undefined) =>
  ms === null || ms === undefined ? null : Math.round(ms * 10) / 10;

export class MachineConditionReader {
  private readonly prerequisites: Pick<PrerequisiteReader, "read">;
  private readonly disks: Pick<DiskReader, "read" | "sample">;
  /** Null when they could not be read. */
  readonly processes: () => Promise<BusyProcess[] | null>;

  constructor(private readonly sources: MachineConditionSources) {
    this.prerequisites = sources.prerequisites ?? new PrerequisiteReader();
    this.disks = sources.disks ?? new DiskReader();
    const read = sources.busyProcesses ?? readBusyProcesses;
    this.processes = remembered(
      async () => read(await ProcessOwners.from(await sources.owners())),
      {
        timeoutMs: PROCESSES_TIMEOUT_MS,
        otherwise: null,
        keepMs: (found) => (found ? KEEP_PROCESSES_MS : 0),
      },
    );
  }

  /** Run by the one-minute load job (`machine-load.ts`). Never throws. */
  sampleDisks(): Promise<void> {
    return within(SAMPLE_TIMEOUT_MS, () => this.disks.sample(), undefined);
  }

  async read(lookFor: readonly string[] = []): Promise<MachineCondition> {
    const [canRun, disks] = await Promise.all([
      this.prerequisites.read(lookFor),
      this.folders().then((folders) => this.disks.read(folders)),
    ]);
    return { canRun, disks, pauses: this.pauses() };
  }

  private async folders(): Promise<DiskFolders> {
    const find = (holds: keyof DiskFolders) =>
      within<string | null>(FOLDER_TIMEOUT_MS, this.sources.folders[holds], null);
    const [data, environments] = await Promise.all([find("data"), find("environments")]);
    return { data, environments };
  }

  private pauses(): MachineCondition["pauses"] {
    const longestPause = this.sources.longestPause ?? longestEventLoopPause;
    const uptimeMs = (this.sources.uptimeMs ?? (() => process.uptime() * 1_000))();
    return MACHINE_WINDOWS.map(({ window, seconds }) => {
      const windowMs = seconds * 1_000;
      const pause = longestPause(windowMs);
      return {
        window,
        coveredSeconds: Math.round(Math.min(windowMs, pause?.coveredMs ?? uptimeMs) / 1_000),
        longestPauseMs: roundedMs(pause?.lagMs),
        longestWriteMs: roundedMs(this.sources.longestWrite(windowMs)),
      };
    });
  }
}
