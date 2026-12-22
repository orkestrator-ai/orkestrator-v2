import { promises as fs } from "node:fs";
import os from "node:os";
import type { CpuInfo } from "node:os";
import { createLogger } from "@orkestrator/protocol/logger";
import { runCommand } from "./shell.js";
import { recurringWorkMetrics, type RecurringWorkMetrics } from "./recurring/index.js";

const log = createLogger("host");

export interface SystemUsageSnapshot {
  cpuPercent: number;
  ramPercent: number;
  gpuPercent: number | null;
  diskPercent: number | null;
  sampledAt: string;
}

interface CpuTimeSnapshot {
  idle: number;
  total: number;
}

interface SystemUsageDependencies {
  platform: NodeJS.Platform;
  cpus: () => CpuInfo[];
  totalMemory: () => number;
  freeMemory: () => number;
  ramPercent: () => Promise<number>;
  ramReader: CachedRamReader;
  diskPercent: (path: string) => Promise<number | null>;
  gpuPercent: () => Promise<number | null>;
  now: () => number;
  delay: (milliseconds: number) => Promise<void>;
  runCommand: (
    command: string,
    args: string[],
    options: { timeoutMs: number },
  ) => Promise<{ stdout: string }>;
  metrics: RecurringWorkMetrics;
  sourceTimeoutMs: number;
}

interface DarwinRamDependencies {
  platform: NodeJS.Platform;
  totalMemory: () => number;
  runCommand: (
    command: string,
    args: string[],
    options: { timeoutMs: number },
  ) => Promise<{ stdout: string }>;
}

export interface DarwinVmStatPages {
  pageSize: number;
  wired: number;
  purgeable: number;
  anonymous: number;
  compressor: number;
}

interface LinuxGpuDependencies {
  platform: NodeJS.Platform;
  listCards: () => Promise<string[]>;
  readFile: (path: string) => Promise<string>;
}

interface DarwinGpuDependencies {
  platform: NodeJS.Platform;
  runCommand: (
    command: string,
    args: string[],
    options: { timeoutMs: number },
  ) => Promise<{ stdout: string }>;
  delay: (milliseconds: number) => Promise<void>;
  sampleCount: number;
}

interface GpuDependencies {
  linuxGpuPercent: () => Promise<number | null>;
  darwinGpuPercent: () => Promise<number | null>;
  runCommand: (
    command: string,
    args: string[],
    options: { timeoutMs: number },
  ) => Promise<{ stdout: string }>;
}

const DARWIN_GPU_UTILIZATION_KEYS = [
  "Device Utilization %",
  "Renderer Utilization %",
  "Tiler Utilization %",
] as const;

/** Keep this above the title-bar meter interval so each poll reuses the last probe. */
export const GPU_AVAILABLE_CACHE_MS = 15_000;
const GPU_UNAVAILABLE_CACHE_MS = 30_000;
export const RAM_AVAILABLE_CACHE_MS = GPU_AVAILABLE_CACHE_MS;
export const RAM_UNAVAILABLE_CACHE_MS = 30_000;
export const DARWIN_GPU_SAMPLE_COUNT = 2;
const DARWIN_GPU_SAMPLE_GAP_MS = 80;
/**
 * CPU is averaged over about this long, whoever read last. The command does not
 * say which client asks, so averaging since the previous reading would let one
 * client's poll cut another's window short and hide a burst from it. It must
 * stay above the renderer's idle cadence (`SYSTEM_USAGE_IDLE_POLL_MS`, 30 s)
 * with room for a late poll, so consecutive idle readings leave no gap.
 */
const CPU_WINDOW_MS = 35_000;
/**
 * How long a counter snapshot is kept to average from. It must stay above
 * `CPU_WINDOW_MS`. A reading with no snapshot this recent falls back to a
 * `CPU_FRESH_SAMPLE_MS` point sample.
 */
const CPU_BASELINE_MAX_AGE_MS = 45_000;
/**
 * A reading sooner than this after the last one reuses its figure, which also
 * bounds the snapshots kept (`CPU_BASELINE_MAX_AGE_MS` over this). It must
 * stay below the fastest client cadence (3 s), or that client's figure freezes.
 */
const CPU_MIN_INTERVAL_MS = 2_000;
/** The point sample taken when there is no recent reading to average from. */
const CPU_FRESH_SAMPLE_MS = 200;
/** How long a filesystem read may hold up a sample; the same bound as the spawned probes. */
export const USAGE_SOURCE_TIMEOUT_MS = 1_500;

function clampPercent(value: number): number {
  return Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;
}

/**
 * Answers `unavailable` when `read` has not settled in time, so a stalled
 * source costs its own figure rather than the whole sample. Filesystem calls
 * cannot be cancelled: a hung one holds a worker thread until the kernel
 * answers. So it stays in flight, one per key, and later reads wait on it
 * rather than adding another.
 */
export function createBoundedRead<K, T>(
  source: string,
  read: (key: K) => Promise<T>,
  unavailable: T,
  timeoutMs: number = USAGE_SOURCE_TIMEOUT_MS,
): (key: K) => Promise<T> {
  const inFlight = new Map<K, Promise<T>>();
  const stalled = new Set<K>();
  return (key) => {
    let pending = inFlight.get(key);
    if (!pending) {
      const started = read(key);
      pending = started;
      inFlight.set(key, started);
      const settled = () => {
        inFlight.delete(key);
        // The log scope is the source: only the last stalled key ends the fault.
        if (stalled.delete(key) && stalled.size === 0) {
          log.recovered("usage.source-stalled", source);
        }
      };
      void started.then(settled, settled);
    }
    const answer = pending;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        stalled.add(key);
        log.throttled("warn", "usage.source-stalled", { scope: source, kind: "timeout" });
        resolve(unavailable);
      }, timeoutMs);
      answer.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  };
}

export function cpuTimes(cpus: CpuInfo[]): CpuTimeSnapshot {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    idle += cpu.times.idle;
    total += Object.values(cpu.times).reduce((sum, value) => sum + value, 0);
  }
  return { idle, total };
}

/** Null means the counters did not describe a measurable CPU interval. */
export function measuredCpuPercent(
  previous: CpuTimeSnapshot,
  current: CpuTimeSnapshot,
): number | null {
  const elapsed = current.total - previous.total;
  const idle = current.idle - previous.idle;
  if (
    !Number.isFinite(elapsed) ||
    !Number.isFinite(idle) ||
    elapsed <= 0 ||
    idle < 0 ||
    idle > elapsed
  )
    return null;
  return clampPercent(((elapsed - idle) / elapsed) * 100);
}

export function cpuPercent(previous: CpuTimeSnapshot, current: CpuTimeSnapshot): number {
  return measuredCpuPercent(previous, current) ?? 0;
}

export async function readDiskPercent(
  path: string,
  statfs: (path: string) => Promise<{ blocks: number; bavail: number }> = fs.statfs,
): Promise<number | null> {
  try {
    const stats = await statfs(path);
    if (stats.blocks <= 0) return null;
    return clampPercent(((stats.blocks - stats.bavail) / stats.blocks) * 100);
  } catch {
    return null;
  }
}

function averagePercent(values: number[]): number | null {
  const valid = values.filter((value) => Number.isFinite(value));
  if (valid.length === 0) return null;
  return clampPercent(valid.reduce((sum, value) => sum + value, 0) / valid.length);
}

const VM_STAT_PAGE_SIZE = /page size of (\d+) bytes/i;
const VM_STAT_LINE = /^(?:"([^"]+)"|([^:]+)):\s+(\d+)\.?/;
const VM_STAT_KEYS = {
  "Pages wired down": "wired",
  "Pages purgeable": "purgeable",
  "Anonymous pages": "anonymous",
  "Pages occupied by compressor": "compressor",
} as const;

/**
 * Activity Monitor "Memory Used" is App + Wired + Compressed. App memory is
 * anonymous pages minus purgeable pages. `os.freemem()` on Darwin is only
 * unused pages, so cached files look like 100% used.
 */
export function parseDarwinVmStat(output: string): DarwinVmStatPages | null {
  const pageSizeMatch = output.match(VM_STAT_PAGE_SIZE);
  const pageSize = Number(pageSizeMatch?.[1]);
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;
  const pages: Partial<Record<(typeof VM_STAT_KEYS)[keyof typeof VM_STAT_KEYS], number>> = {};
  for (const line of output.split("\n")) {
    const match = line.trim().match(VM_STAT_LINE);
    if (!match) continue;
    const key = (match[1] ?? match[2] ?? "") as keyof typeof VM_STAT_KEYS;
    const mapped = VM_STAT_KEYS[key];
    if (!mapped) continue;
    const count = Number(match[3]);
    if (!Number.isFinite(count) || count < 0) continue;
    pages[mapped] = count;
  }
  if (
    pages.wired === undefined ||
    pages.purgeable === undefined ||
    pages.anonymous === undefined ||
    pages.compressor === undefined
  ) {
    return null;
  }
  return {
    pageSize,
    wired: pages.wired,
    purgeable: pages.purgeable,
    anonymous: pages.anonymous,
    compressor: pages.compressor,
  };
}

export function darwinRamPercentFromVmStat(output: string, totalBytes: number): number | null {
  const stats = parseDarwinVmStat(output);
  if (!stats || totalBytes <= 0) return null;
  const app = Math.max(0, stats.anonymous - stats.purgeable);
  const used = (app + stats.wired + stats.compressor) * stats.pageSize;
  return clampPercent((used / totalBytes) * 100);
}

export async function readDarwinRamPercent(
  dependencies: Partial<DarwinRamDependencies> = {},
): Promise<number | null> {
  const platform = dependencies.platform ?? process.platform;
  if (platform !== "darwin") return null;
  const execute = dependencies.runCommand ?? runCommand;
  const totalMemory = dependencies.totalMemory ?? os.totalmem;
  try {
    const result = await execute("vm_stat", [], { timeoutMs: 1_500 });
    return darwinRamPercentFromVmStat(result.stdout, totalMemory());
  } catch {
    return null;
  }
}

export async function readRamPercent(
  dependencies: Partial<DarwinRamDependencies & Pick<SystemUsageDependencies, "freeMemory">> = {},
): Promise<number> {
  const darwin = await readDarwinRamPercent(dependencies);
  if (darwin !== null) return darwin;
  const total = (dependencies.totalMemory ?? os.totalmem)();
  const free = (dependencies.freeMemory ?? os.freemem)();
  return total > 0 ? clampPercent(((total - free) / total) * 100) : 0;
}

export function parsePercentLines(output: string): number[] {
  return output
    .split("\n")
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
    .map(Number)
    .filter((value) => Number.isFinite(value));
}

export async function readLinuxGpuPercent(
  dependencies: Partial<LinuxGpuDependencies> = {},
): Promise<number | null> {
  const platform = dependencies.platform ?? process.platform;
  if (platform !== "linux") return null;
  const listCards =
    dependencies.listCards ??
    (async () =>
      (await fs.readdir("/sys/class/drm", { withFileTypes: true }))
        // Entries under /sys/class are normally symlinks rather than physical
        // directories, so the stable card name is the useful discriminator.
        .filter((entry) => /^card\d+$/.test(entry.name))
        .map((entry) => entry.name));
  const readFile = dependencies.readFile ?? ((path: string) => fs.readFile(path, "utf8"));

  try {
    const values = await Promise.all(
      (await listCards()).map(async (card) => {
        try {
          const [value] = parsePercentLines(
            await readFile(`/sys/class/drm/${card}/device/gpu_busy_percent`),
          );
          return value ?? Number.NaN;
        } catch {
          return Number.NaN;
        }
      }),
    );
    return averagePercent(values);
  } catch {
    return null;
  }
}

// Apple Silicon often reports Device Utilization % as 0 while Renderer or
// Tiler utilization tracks the work Activity Monitor shows. Take the peak of
// the three per accelerator, then average across devices like the Linux reader.
export function parseDarwinGpuPercent(output: string): number | null {
  const devicePercents: number[] = [];
  for (const match of output.matchAll(/"PerformanceStatistics"\s*=\s*\{([^}]*)\}/g)) {
    const body = match[1] ?? "";
    const values: number[] = [];
    for (const key of DARWIN_GPU_UTILIZATION_KEYS) {
      const keyMatch = body.match(new RegExp(`"${key}"\\s*=\\s*(\\d+(?:\\.\\d+)?)`));
      if (!keyMatch) continue;
      const value = Number(keyMatch[1]);
      if (Number.isFinite(value)) values.push(value);
    }
    if (values.length > 0) devicePercents.push(Math.max(...values));
  }
  return averagePercent(devicePercents);
}

export async function readDarwinGpuPercent(
  dependencies: Partial<DarwinGpuDependencies> = {},
): Promise<number | null> {
  const platform = dependencies.platform ?? process.platform;
  if (platform !== "darwin") return null;
  const execute = dependencies.runCommand ?? runCommand;
  const delay =
    dependencies.delay ??
    ((milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const sampleCount = dependencies.sampleCount ?? DARWIN_GPU_SAMPLE_COUNT;

  // IOAccelerator utilization is a point sample and is often 0 between GPU
  // command bursts. Keep the peak across a short window so the meter reports
  // activity during GPU work instead of the idle gaps between bursts.
  const samples: number[] = [];
  for (let index = 0; index < sampleCount; index += 1) {
    if (index > 0) await delay(DARWIN_GPU_SAMPLE_GAP_MS);
    try {
      const result = await execute("ioreg", ["-r", "-d", "1", "-w", "0", "-c", "IOAccelerator"], {
        timeoutMs: 1_500,
      });
      const value = parseDarwinGpuPercent(result.stdout);
      if (value !== null) samples.push(value);
    } catch {
      // A single missed snapshot is not fatal; later samples can still succeed.
    }
  }
  if (samples.length === 0) return null;
  return clampPercent(Math.max(...samples));
}

// The only GPU source with no timeout of its own: a sysfs read wakes the device
// and waits on its driver.
const boundedLinuxGpuPercent = createBoundedRead<void, number | null>(
  "gpu-sysfs",
  () => readLinuxGpuPercent(),
  null,
);

export async function readGpuPercent(
  dependencies: Partial<GpuDependencies> = {},
): Promise<number | null> {
  const linuxGpuPercent = dependencies.linuxGpuPercent ?? boundedLinuxGpuPercent;
  const darwinGpuPercent = dependencies.darwinGpuPercent ?? readDarwinGpuPercent;
  const execute = dependencies.runCommand ?? runCommand;
  const sysfsPercent = await linuxGpuPercent();
  if (sysfsPercent !== null) return sysfsPercent;
  const ioregPercent = await darwinGpuPercent();
  if (ioregPercent !== null) return ioregPercent;

  try {
    const result = await execute(
      "nvidia-smi",
      ["--query-gpu=utilization.gpu", "--format=csv,noheader,nounits"],
      { timeoutMs: 1_500 },
    );
    return averagePercent(parsePercentLines(result.stdout));
  } catch {
    return null;
  }
}

/** RAM percent at a time; a reading still fresh then is reused and a probe in flight is joined. */
export type CachedRamReader = (sampledAt: number) => Promise<number>;

export function createCachedRamReader(
  dependencies: Partial<
    DarwinRamDependencies & Pick<SystemUsageDependencies, "freeMemory" | "now">
  > = {},
): CachedRamReader {
  const platform = dependencies.platform ?? process.platform;
  const totalMemory = dependencies.totalMemory ?? os.totalmem;
  const freeMemory = dependencies.freeMemory ?? os.freemem;
  const execute = dependencies.runCommand ?? runCommand;
  const now = dependencies.now ?? Date.now;
  let cachedRam: { value: number; expiresAt: number } | null = null;
  let pendingRam: Promise<number> | null = null;
  let lastDarwinRam: number | null = null;

  const fallbackRamPercent = (): number => {
    const total = totalMemory();
    const free = freeMemory();
    return total > 0 ? clampPercent(((total - free) / total) * 100) : 0;
  };

  const probeRam = async (): Promise<{ value: number; darwinFailed: boolean }> => {
    if (platform !== "darwin") {
      return {
        value: await readRamPercent({ platform, totalMemory, freeMemory, runCommand: execute }),
        darwinFailed: false,
      };
    }
    const darwin = await readDarwinRamPercent({
      platform,
      totalMemory,
      runCommand: execute,
    });
    if (darwin !== null) {
      lastDarwinRam = darwin;
      return { value: darwin, darwinFailed: false };
    }
    // vm_stat failed or parsed empty. Reuse the last good Darwin reading
    // rather than os.freemem(), which treats cached files as used.
    return { value: lastDarwinRam ?? fallbackRamPercent(), darwinFailed: true };
  };

  return (sampledAt) => {
    if (cachedRam && cachedRam.expiresAt > sampledAt) return Promise.resolve(cachedRam.value);
    if (pendingRam) return pendingRam;

    pendingRam = (async () => {
      try {
        const { value, darwinFailed } = await probeRam();
        cachedRam = {
          value,
          expiresAt: now() + (darwinFailed ? RAM_UNAVAILABLE_CACHE_MS : RAM_AVAILABLE_CACHE_MS),
        };
        return value;
      } finally {
        pendingRam = null;
      }
    })();
    return pendingRam;
  };
}

/**
 * This host's RAM reader, shared by the title-bar meter and the machine-load
 * sampler so that together they run one `vm_stat` per cache period, not two.
 */
export const hostRamReader = createCachedRamReader();

/**
 * Keeps sampling state and probe caches in the backend. Concurrent command
 * calls share one snapshot, and a stale CPU baseline is refreshed over a
 * bounded interval before it is presented as current usage.
 */
export function createSystemUsageReader(
  dependencies: Partial<SystemUsageDependencies> = {},
): (diskPath: string) => Promise<SystemUsageSnapshot> {
  const cpus = dependencies.cpus ?? os.cpus;
  const totalMemory = dependencies.totalMemory ?? os.totalmem;
  const freeMemory = dependencies.freeMemory ?? os.freemem;
  const diskPercent = createBoundedRead(
    "disk",
    dependencies.diskPercent ?? readDiskPercent,
    null,
    dependencies.sourceTimeoutMs,
  );
  const gpuPercent = dependencies.gpuPercent ?? readGpuPercent;
  const platform = dependencies.platform ?? process.platform;
  const execute = dependencies.runCommand ?? runCommand;
  const now = dependencies.now ?? Date.now;
  const metrics = dependencies.metrics ?? recurringWorkMetrics;
  const delay =
    dependencies.delay ??
    ((milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  /** Counter snapshots to average from, oldest first; never empty. */
  let cpuHistory = [{ times: cpuTimes(cpus()), sampledAt: now() }];
  let lastCpuUsage: number | null = null;
  let pendingCpu: Promise<number> | null = null;
  let cachedGpu: { value: number | null; expiresAt: number } | null = null;
  let pendingGpu: Promise<number | null> | null = null;
  const pendingReads = new Map<string, Promise<SystemUsageSnapshot>>();
  const cachedRamPercent =
    dependencies.ramReader ??
    createCachedRamReader({ platform, totalMemory, freeMemory, runCommand: execute, now });

  const calculateCpu = async (): Promise<number> => {
    const sampleStartedAt = now();
    const latestAge = sampleStartedAt - cpuHistory.at(-1)!.sampledAt;
    if (lastCpuUsage === null || latestAge > CPU_BASELINE_MAX_AGE_MS) {
      const freshBaseline = cpuTimes(cpus());
      await delay(CPU_FRESH_SAMPLE_MS);
      const current = cpuTimes(cpus());
      const usage = cpuPercent(freshBaseline, current);
      cpuHistory = [{ times: current, sampledAt: now() }];
      lastCpuUsage = usage;
      return usage;
    }

    if (latestAge < CPU_MIN_INTERVAL_MS) return lastCpuUsage;

    // The latest snapshot is recent enough, so at least one is always kept.
    cpuHistory = cpuHistory.filter(
      ({ sampledAt }) => sampleStartedAt - sampledAt <= CPU_BASELINE_MAX_AGE_MS,
    );
    // The newest snapshot that spans the window, or the longest span there is.
    const baseline =
      cpuHistory.findLast(({ sampledAt }) => sampleStartedAt - sampledAt >= CPU_WINDOW_MS) ??
      cpuHistory[0]!;
    const current = cpuTimes(cpus());
    const usage = cpuPercent(baseline.times, current);
    cpuHistory.push({ times: current, sampledAt: sampleStartedAt });
    lastCpuUsage = usage;
    return usage;
  };

  const sampleCpu = (): Promise<number> => {
    if (pendingCpu) return pendingCpu;
    const sample = calculateCpu();
    pendingCpu = sample;
    const clearPending = () => {
      if (pendingCpu === sample) pendingCpu = null;
    };
    void sample.then(clearPending, clearPending);
    return sample;
  };

  const sampleGpu = (sampledAt: number): Promise<number | null> => {
    if (cachedGpu && cachedGpu.expiresAt > sampledAt) return Promise.resolve(cachedGpu.value);
    if (pendingGpu) return pendingGpu;

    pendingGpu = (async () => {
      try {
        const value = await gpuPercent();
        cachedGpu = {
          value,
          expiresAt: now() + (value === null ? GPU_UNAVAILABLE_CACHE_MS : GPU_AVAILABLE_CACHE_MS),
        };
        return value;
      } finally {
        pendingGpu = null;
      }
    })();
    return pendingGpu;
  };

  const sampleRam = (sampledAt: number): Promise<number> =>
    dependencies.ramPercent ? dependencies.ramPercent() : cachedRamPercent(sampledAt);

  return (diskPath) => {
    metrics.requested("system-usage-sample");
    const pending = pendingReads.get(diskPath);
    if (pending) {
      metrics.coalesced("system-usage-sample");
      return pending;
    }

    const read = metrics.observe("system-usage-sample", async () => {
      const cpuUsage = await sampleCpu();
      const sampledAt = now();
      const [ramUsage, diskUsage, gpuUsage] = await Promise.all([
        sampleRam(sampledAt),
        diskPercent(diskPath),
        sampleGpu(sampledAt),
      ]);

      return {
        cpuPercent: cpuUsage,
        ramPercent: ramUsage,
        gpuPercent: gpuUsage,
        diskPercent: diskUsage,
        sampledAt: new Date(sampledAt).toISOString(),
      };
    });
    pendingReads.set(diskPath, read);
    const clearPending = () => {
      if (pendingReads.get(diskPath) === read) pendingReads.delete(diskPath);
    };
    void read.then(clearPending, clearPending);
    return read;
  };
}
