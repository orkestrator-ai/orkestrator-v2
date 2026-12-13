import { linuxProcessIdentity, type BackendInstanceDescriptor } from "../backend-instance.js";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";

/**
 * When a process started, in epoch milliseconds, or null when it cannot be
 * read (no such process, an unsupported platform, unreadable `/proc`, `ps`
 * failing or printing something unexpected).
 *
 * A pid alone does not identify a process: once a backend exits, its pid can
 * be handed to a later process of the same user. Comparing this with the
 * `startedAt` the backend wrote into its descriptor tells the two apart.
 */
export type ProcessStartReader = (pid: number) => Promise<number | null>;

export interface ProcessStartSources {
  platform: NodeJS.Platform;
  readText(file: string): Promise<string>;
  /** Runs `ps` with these arguments; resolves its stdout, rejects on any failure. */
  runPs(args: string[]): Promise<string>;
}

// The kernel reports start times to user space in USER_HZ ticks, which is 100
// on every architecture Linux runs Node on (it is fixed by the ABI, not by
// the kernel's own CONFIG_HZ).
const LINUX_USER_HZ = 100;
const PS_TIMEOUT_MS = 2_000;

/** Only absolute paths, so a planted `ps` earlier on PATH is never run. */
const PS_PATH = "/bin/ps";

const defaultSources: ProcessStartSources = {
  platform: process.platform,
  readText: (file) => readFile(file, "utf8"),
  runPs: (args) =>
    new Promise((resolve, reject) => {
      execFile(
        PS_PATH,
        args,
        {
          encoding: "utf8",
          timeout: PS_TIMEOUT_MS,
          maxBuffer: 4096,
          // A fixed locale and UTC make `lstart` parseable without guessing.
          env: { ...process.env, LC_ALL: "C", TZ: "UTC0" },
        },
        (error, stdout) => (error ? reject(error) : resolve(stdout)),
      );
    }),
};

export function createProcessStartReader(
  sources: ProcessStartSources = defaultSources,
): ProcessStartReader {
  return async (pid) => {
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    try {
      if (sources.platform === "linux") return await linuxStartTime(pid, sources);
      if (sources.platform === "darwin") {
        return parsePsLstart(await sources.runPs(["-o", "lstart=", "-p", String(pid)]));
      }
    } catch {
      // Unreadable is reported as null; the caller decides what that means.
    }
    return null;
  };
}

export const readProcessStartTime: ProcessStartReader = createProcessStartReader();

async function linuxStartTime(pid: number, sources: ProcessStartSources): Promise<number | null> {
  const ticks = parseProcStatStartTicks(await sources.readText(`/proc/${pid}/stat`));
  const bootSeconds = parseProcStatBootTime(await sources.readText("/proc/stat"));
  if (ticks === null || bootSeconds === null) return null;
  return bootSeconds * 1000 + Math.round((ticks * 1000) / LINUX_USER_HZ);
}

/**
 * Field 22 (`starttime`) of `/proc/<pid>/stat`, in ticks since boot. The
 * command name (field 2) is parenthesised and may itself contain spaces or
 * parentheses, so fields are counted from the last `)`.
 */
export function parseProcStatStartTicks(stat: string): number | null {
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  const value = stat
    .slice(close + 2)
    .split(" ")
    .at(19);
  if (!value || !/^\d+$/.test(value)) return null;
  const ticks = Number(value);
  return Number.isSafeInteger(ticks) ? ticks : null;
}

/** The `btime` line of `/proc/stat`: boot time in seconds since the epoch. */
export function parseProcStatBootTime(stat: string): number | null {
  const match = /^btime (\d+)$/m.exec(stat);
  if (!match) return null;
  const seconds = Number(match[1]);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * `ps -o lstart=` under `LC_ALL=C TZ=UTC0`, such as `Thu Nov  5 16:35:38 2026`.
 * Parsed by hand as UTC: `Date.parse` would read it in the local zone.
 */
export function parsePsLstart(output: string): number | null {
  const match = /^[A-Z][a-z]{2} +([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(
    output.trim(),
  );
  if (!match) return null;
  const month = MONTHS.indexOf(match[1]!);
  if (month < 0) return null;
  const [day, hours, minutes, seconds, year] = match.slice(2).map(Number) as [
    number,
    number,
    number,
    number,
    number,
  ];
  const time = Date.UTC(year, month, day, hours, minutes, seconds);
  return Number.isFinite(time) ? time : null;
}

/** No epoch conversion: changing btime cannot change this identity. */
export async function readLinuxProcessIdentity(
  pid: number,
  readText: (file: string) => Promise<string> = defaultSources.readText,
): Promise<string | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const boot = await readText("/proc/sys/kernel/random/boot_id");
    return linuxProcessIdentity(boot, await readText(`/proc/${pid}/stat`));
  } catch {
    return null;
  }
}

/**
 * Whether `pid` is a live process this user can signal. `EPERM` means the pid
 * now belongs to another user, so it is not our backend: counting it as alive
 * would let a stale descriptor send the token to whoever took over its port.
 */
export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * How far the descriptor's pid may have started before its `startedAt`. The
 * backend writes `startedAt` once it is serving, after opening its store and
 * starting its listeners, so the process legitimately predates it by however
 * long that boot took. A pid reused after the backend exited can only have
 * started later, so this bound costs nothing against reuse; it refuses a pid
 * that names some much older process instead (a descriptor written in another
 * pid namespace, for instance).
 */
export const DESCRIPTOR_START_BEFORE_TOLERANCE_MS = 60 * 60 * 1000;

/**
 * How far the pid's process may appear to have started after `startedAt`.
 * A genuine backend started before writing it, so this only absorbs
 * measurement: `/proc/stat`'s boot time and `ps -o lstart` both have
 * one-second resolution, and a small wall-clock correction between the write
 * and the check shifts one reading against the other. A reused pid would have
 * to belong to a process started within this window after the backend wrote
 * its descriptor, which needs the backend to die and the pid space to wrap in
 * that time.
 */
export const DESCRIPTOR_START_AFTER_TOLERANCE_MS = 30 * 1000;

/**
 * Why the process holding `descriptor.pid` is not the backend that wrote the
 * descriptor, or null when it is; the reason completes "The backend …".
 * Checked before any token is read or sent: a stale descriptor whose pid now
 * belongs to another process of this user would otherwise send the token to
 * whoever took over the old port. A start time that cannot be read is refused
 * rather than trusted, since nothing then ties the pid to the backend.
 */
/** The first published release whose backend descriptor carries `processIdentity` (#1848). */
export const FIRST_LINUX_PROCESS_IDENTITY_RELEASE = "2.36.4-beta";

export async function descriptorProcessRefusal(
  descriptor: Pick<BackendInstanceDescriptor, "pid" | "startedAt" | "processIdentity">,
  readStart: ProcessStartReader = readProcessStartTime,
  alive: (pid: number) => boolean = processIsAlive,
  linuxIdentity = readLinuxProcessIdentity,
): Promise<string | null> {
  if (!alive(descriptor.pid)) return "is not running as your user (its descriptor is stale)";
  if (process.platform === "linux" && readStart === readProcessStartTime) {
    if (!descriptor.processIdentity) {
      // Permanent: backends before #1848 publish no identity, and the
      // start-time check is not a safe fallback here (it would reopen the
      // pid-reuse window), so a descriptor without one is never trusted.
      return `cannot be confirmed: it publishes no Linux process identity (Orkestrator ${FIRST_LINUX_PROCESS_IDENTITY_RELEASE} and later do). Update and restart that backend`;
    }
    const identity = await linuxIdentity(descriptor.pid);
    if (identity === null)
      return "cannot be confirmed: its Linux process identity could not be read";
    return identity === descriptor.processIdentity
      ? null
      : "is not running: its process identity changed (its descriptor is stale)";
  }
  const startedAt = Date.parse(descriptor.startedAt);
  if (!Number.isFinite(startedAt)) {
    return "cannot be confirmed: its descriptor has no valid start time";
  }
  const actual = await readStart(descriptor.pid);
  if (actual === null) {
    return `cannot be confirmed: the start time of process ${descriptor.pid} could not be read`;
  }
  if (
    actual > startedAt + DESCRIPTOR_START_AFTER_TOLERANCE_MS ||
    actual < startedAt - DESCRIPTOR_START_BEFORE_TOLERANCE_MS
  ) {
    return `is not running: pid ${descriptor.pid} belongs to a process started at ${new Date(actual).toISOString()}, but the backend started at ${new Date(startedAt).toISOString()} (its descriptor is stale)`;
  }
  return null;
}
