import { readFile, realpath, stat, statfs } from "node:fs/promises";
import path from "node:path";
import type { MachineDisk } from "@orkestrator/protocol/contract/domains/nodes";
import {
  MACHINE_LOAD_WINDOW_MEDIUM,
  MACHINE_LOAD_WINDOW_SHORT,
} from "@orkestrator/protocol/machine-load";

import { runCommand } from "../shell.js";
import { within } from "./remembered.js";

/**
 * Size, free space and activity of the volumes Orkestrator writes to. Activity
 * comes from counters the system keeps anyway, read once a minute by the job
 * that samples processor load (`machine-load.ts`), and is held in memory only:
 * after a restart `coveredSeconds` says how little there is.
 */

/** The same windows as the processor's. */
export const MACHINE_WINDOWS = [MACHINE_LOAD_WINDOW_SHORT, MACHINE_LOAD_WINDOW_MEDIUM] as const;
const HISTORY_MS = MACHINE_LOAD_WINDOW_MEDIUM.seconds * 1_000;
/** Longer than this between readings is a sleeping host, and counts as no history. */
const MAX_GAP_MS = 3 * 60_000;
const MAX_SAMPLES = 128;
const READ_TIMEOUT_MS = 3_000;

/** Running totals since the system started. Null: this system does not report it. */
export interface DiskCounters {
  busyMs: number | null;
  writes: number | null;
  writeMs: number | null;
}

interface DiskSample {
  startMs: number;
  endMs: number;
  busyMs: number | null;
  writes: number | null;
  writeMs: number | null;
}

export interface DiskProbes {
  platform: NodeJS.Platform;
  /** Wall clock, as in `machine-load.ts`, so that a sleeping host shows as a gap. */
  now: () => number;
  /** Which disk holds this folder, in a form `counters` knows. Null: not known. */
  diskOf: (folder: string) => Promise<string | null>;
  /** The counters of every disk, by the same names. */
  counters: () => Promise<ReadonlyMap<string, DiskCounters>>;
  /** A volume and its space. */
  space: (folder: string) => Promise<{ volume: string; sizeBytes: number; freeBytes: number }>;
  /** How long one volume, or one reading of the counters, is waited for. */
  timeoutMs?: number;
}

interface Volume {
  holds: string;
  disk: string | null;
  volume: string | null;
  sizeBytes: number | null;
  freeBytes: number | null;
}

/** Null: which folder it is could not be found out, so its volume is unknown. */
export interface DiskFolders {
  data: string | null;
  environments: string | null;
}

const unescaped = (text: string) =>
  text.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)));

/** The device a folder is mounted from: the deepest mount point above it, the last one there. */
export function mountSource(
  mountinfo: string,
  folder: string,
): { id: string; source: string } | null {
  let found: { id: string; source: string; length: number } | null = null;
  for (const line of mountinfo.split("\n")) {
    const [before, after] = line.split(" - ");
    const fields = before?.split(" ") ?? [];
    const source = after?.split(" ")[1];
    if (!source || !fields[4]) continue;
    const point = unescaped(fields[4]);
    const inside = point === "/" || folder === point || folder.startsWith(`${point}/`);
    if (inside && (!found || point.length >= found.length))
      found = { id: fields[2]!, source: unescaped(source), length: point.length };
  }
  return found && { id: found.id, source: found.source };
}

/** `/proc/diskstats`, by `major:minor`. */
export function parseDiskstats(text: string): Map<string, DiskCounters> {
  const disks = new Map<string, DiskCounters>();
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 14) continue;
    const numbers = fields.slice(3).map(Number);
    if (!numbers.every(Number.isFinite)) continue;
    const [reads, , , , writes, , , writeMs, , busyMs] = numbers as [number, ...number[]];
    // With accounting switched off every figure stays 0 for good.
    const counts = reads > 0 || writes! > 0 || busyMs! > 0;
    disks.set(
      `${fields[0]}:${fields[1]}`,
      counts
        ? { busyMs: busyMs!, writes: writes!, writeMs: writeMs! }
        : { busyMs: null, writes: null, writeMs: null },
    );
  }
  return disks;
}

const MAC_DISK = "disk";

/**
 * `ioreg`'s block storage drivers. macOS reports the time writes took (in
 * nanoseconds), but not how long a disk was busy. It does not say which one
 * holds an APFS volume either, so with more than one disk, an idle one
 * included, nothing is known about any.
 */
export function parseDarwinDrivers(text: string): Map<string, DiskCounters> {
  const drivers = [...text.matchAll(/"Statistics" = \{([^}]*)\}/g)];
  if (drivers.length !== 1) return new Map();
  const figure = (name: string) => {
    const value = new RegExp(`"${name} \\(Write\\)"=(\\d+)`).exec(drivers[0]![1]!)?.[1];
    return value === undefined ? null : Number(value);
  };
  const time = figure("Total Time");
  return new Map([
    [
      MAC_DISK,
      { writes: figure("Operations"), writeMs: time === null ? null : time / 1e6, busyMs: null },
    ],
  ]);
}

/**
 * `df -P <folder>` on macOS: the local disk, or null for a volume that is on
 * none, such as a network share.
 */
export function parseDarwinVolume(text: string): string | null {
  return /^\/dev\/disk\d/.test(text.trim().split("\n").at(-1)!) ? MAC_DISK : null;
}

const systemProbes = (): DiskProbes => ({
  platform: process.platform,
  now: Date.now,
  diskOf: async (folder) => {
    if (process.platform === "darwin") {
      const { stdout } = await runCommand("/bin/df", ["-P", folder], { timeoutMs: 1_500 });
      return parseDarwinVolume(stdout);
    }
    if (process.platform !== "linux") return null;
    const mount = mountSource(await readFile("/proc/self/mountinfo", "utf8"), folder);
    if (!mount) return null;
    // Btrfs and others show a made-up number for the mount; the device has the real one.
    let id = mount.id;
    if (id.startsWith("0:")) {
      if (!mount.source.startsWith("/dev/")) return null;
      const { rdev } = await stat(mount.source);
      id = `${(rdev >> 8) & 0xfff}:${(rdev & 0xff) | ((rdev >> 12) & 0xfff00)}`;
    }
    // Other partitions keep the same disk busy, so the whole disk is measured.
    try {
      const device = await realpath(`/sys/dev/block/${id}`);
      await stat(path.join(device, "partition"));
      return (await readFile(path.join(path.dirname(device), "dev"), "utf8")).trim();
    } catch {
      return id;
    }
  },
  counters: async () => {
    if (process.platform === "linux")
      return parseDiskstats(await readFile("/proc/diskstats", "utf8"));
    if (process.platform !== "darwin") return new Map();
    const { stdout } = await runCommand(
      "ioreg",
      ["-r", "-d", "1", "-w", "0", "-c", "IOBlockStorageDriver"],
      { timeoutMs: 1_500 },
    );
    return parseDarwinDrivers(stdout);
  },
  space: async (folder) => {
    const [{ dev }, fs] = await Promise.all([stat(folder), statfs(folder)]);
    return {
      volume: String(dev),
      sizeBytes: fs.blocks * fs.bsize,
      freeBytes: fs.bavail * fs.bsize,
    };
  },
});

/** The folder itself, or the nearest one above it that exists. */
async function existing(folder: string): Promise<string> {
  for (let current = path.resolve(folder); ; current = path.dirname(current)) {
    try {
      return await realpath(current);
    } catch (error) {
      if (current === path.dirname(current)) throw error;
    }
  }
}

const difference = (after: number | null, before: number | null) =>
  after === null || before === null ? null : after - before;

export class DiskReader {
  private readonly probes: DiskProbes;
  private readonly history = new Map<string, DiskSample[]>();
  private last: { at: number; counters: ReadonlyMap<string, DiskCounters> } | null = null;
  private sampling: Promise<void> | null = null;

  constructor(probes: Partial<DiskProbes> = {}) {
    this.probes = { ...systemProbes(), ...probes };
  }

  /** One reading of the counters. It never throws, and a hung one is not started twice. */
  sample(): Promise<void> {
    this.sampling ??= this.takeSample()
      .catch(() => undefined)
      .finally(() => {
        this.sampling = null;
      });
    const running = this.sampling;
    return within(this.probes.timeoutMs ?? READ_TIMEOUT_MS, () => running, undefined);
  }

  private async takeSample(): Promise<void> {
    const counters = await this.probes.counters();
    const at = this.probes.now();
    const before = this.last;
    this.last = { at, counters };
    if (!before) return;
    // The clock went back: what is dated after now could never age out.
    if (at <= before.at) this.history.clear();
    if (at <= before.at || at - before.at > MAX_GAP_MS) return;
    for (const [disk, now] of counters) {
      const then = before.counters.get(disk);
      if (!then) continue;
      const sample: DiskSample = {
        startMs: before.at,
        endMs: at,
        busyMs: difference(now.busyMs, then.busyMs),
        writes: difference(now.writes, then.writes),
        writeMs: difference(now.writeMs, then.writeMs),
      };
      // A counter that wrapped or started again.
      if ([sample.busyMs, sample.writes, sample.writeMs].some((n) => n !== null && n < 0)) continue;
      const samples = this.history.get(disk) ?? [];
      samples.push(sample);
      while (samples.length > MAX_SAMPLES || samples[0]!.endMs <= at - HISTORY_MS) samples.shift();
      this.history.set(disk, samples);
    }
    // Disks that went away.
    for (const disk of this.history.keys()) if (!counters.has(disk)) this.history.delete(disk);
  }

  private activity(disk: string | null): MachineDisk["activity"] {
    const now = this.probes.now();
    const all = (disk !== null && this.history.get(disk)) || [];
    // While readings are on schedule a window ends at the newest, as the processor's do.
    const newest = all.at(-1)?.endMs ?? now;
    const end = now - newest <= MAX_GAP_MS && newest <= now ? newest : now;
    return MACHINE_WINDOWS.map(({ window, seconds }) => {
      const start = end - seconds * 1_000;
      const samples = all.filter((s) => s.endMs > start && s.endMs <= end);
      const length = (s: DiskSample) => s.endMs - s.startMs;
      // Of the sample that began before the window, only its share inside it counts.
      const sum = (read: (sample: DiskSample) => number | null) => {
        const values = samples.flatMap((s) => {
          const value = read(s);
          const inside = s.endMs - Math.max(s.startMs, start);
          return value === null ? [] : [value * (inside / length(s))];
        });
        return values.length ? values.reduce((total, value) => total + value, 0) : null;
      };
      const busy = sum((s) => s.busyMs);
      // Time in which the disk did not say whether it was busy is no idle time.
      const known = sum((s) => (s.busyMs === null ? null : length(s)));
      const writes = sum((s) => s.writes);
      const writeMs = sum((s) => s.writeMs);
      return {
        window,
        coveredSeconds: Math.round((sum(length) ?? 0) / 1_000),
        busyPercent:
          busy === null || !known ? null : Math.min(100, Math.round((busy / known) * 1_000) / 10),
        // Nothing written says nothing about how long a write takes.
        writeMs: !writes || writeMs === null ? null : Math.round((writeMs / writes) * 10) / 10,
      };
    });
  }

  /** One entry a volume; a folder that does not answer in time has unknown figures. */
  async read(folders: DiskFolders): Promise<MachineDisk[]> {
    const volumes = await Promise.all(
      (["data", "environments"] as const).map((holds) =>
        within<Volume>(
          this.probes.timeoutMs ?? READ_TIMEOUT_MS,
          async () => {
            const named = folders[holds];
            if (named === null) throw new Error("Which folder this is could not be found out.");
            const folder = await existing(named);
            const [space, disk] = await Promise.all([
              this.probes.space(folder),
              this.probes.diskOf(folder).catch(() => null),
            ]);
            return { holds, disk, ...space };
          },
          { holds, disk: null, volume: null, sizeBytes: null, freeBytes: null },
        ),
      ),
    );
    const disks: Array<MachineDisk & { volume: string | null }> = [];
    for (const { holds, disk, volume, sizeBytes, freeBytes } of volumes) {
      const same = disks.findIndex((entry) => volume !== null && entry.volume === volume);
      if (same >= 0) disks[same] = { ...disks[same]!, holds: [...disks[same]!.holds, holds] };
      else
        disks.push({ volume, holds: [holds], sizeBytes, freeBytes, activity: this.activity(disk) });
    }
    return disks.map(({ volume: _volume, ...disk }) => disk);
  }
}
