import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import type { DockerCapacity } from "@orkestrator/protocol/container-resources";

type Limit = number | null | undefined;
type WorkerLimits = NonNullable<DockerCapacity["workerLimits"]>;

async function read(file: string) {
  return readFile(file, "utf8").then(
    (value) => value.trim(),
    () => undefined,
  );
}

function count(raw: string | undefined): Limit {
  if (raw === "max") return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function cpuLimit(quotaText?: string, periodText?: string): Limit {
  const quota = count(quotaText);
  const period = count(periodText);
  return quota === null ? null : quota && period ? quota / period : undefined;
}

function effective(total: number | null, limit: Limit): number | null {
  if (limit === undefined || total === null) return null;
  return limit === null ? total : Math.min(total, limit);
}

async function v1Limits(root: string): Promise<WorkerLimits> {
  // Docker mounts each v1 controller at the container's own cgroup.
  const [quota, period, memory, processes] = await Promise.all([
    read(`${root}/cpu/cpu.cfs_quota_us`),
    read(`${root}/cpu/cpu.cfs_period_us`),
    read(`${root}/memory/memory.limit_in_bytes`),
    read(`${root}/pids/pids.max`),
  ]);
  return {
    cpus: cpuLimit(quota === "-1" ? "max" : quota, period),
    // v1's unlimited sentinel is LONG_MAX rounded down to the page size.
    memoryBytes: Number(memory) >= 2 ** 60 ? null : count(memory),
    pids: count(processes),
  };
}

async function v2Directory(root: string, proc: string): Promise<string | undefined> {
  const membership = (await read(`${proc}/cgroup`))?.match(/^0::(\/.*)$/m)?.[1];
  if (!membership || membership.split("/").includes("..")) return undefined;
  if (membership === "/") return root; // Private cgroup namespace.

  // A host namespace can expose either the whole hierarchy or a bind-mounted subtree.
  const mount = (await read(`${proc}/mountinfo`))
    ?.split("\n")
    .find((line) => line.split(" ")[4] === "/sys/fs/cgroup" && line.includes(" - cgroup2 "));
  if (!mount) return undefined;
  const mountedRoot = mount
    .split(" ")[3]!
    .replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
  const relative = posix.relative(mountedRoot, membership);
  if (relative === ".." || relative.startsWith("../")) return undefined;
  return posix.join(root, relative);
}

async function v2Limits(root: string, proc: string): Promise<WorkerLimits> {
  const leaf = await v2Directory(root, proc);
  if (!leaf) return {};
  const limits: WorkerLimits = {};
  // Each controller can have a different tightest ancestor. The hierarchy
  // root normally lacks *.max files. Missing leaf values stay unknown.
  for (let dir = leaf; ; dir = posix.dirname(dir)) {
    const [cpu, memory, processes] = await Promise.all([
      read(`${dir}/cpu.max`),
      read(`${dir}/memory.max`),
      read(`${dir}/pids.max`),
    ]);
    const [quota, period] = cpu?.split(/\s+/) ?? [];
    const current = {
      cpus: cpuLimit(quota, period),
      memoryBytes: count(memory),
      pids: count(processes),
    };
    for (const axis of ["cpus", "memoryBytes", "pids"] as const) {
      const value = current[axis];
      if (dir === leaf) limits[axis] = value;
      else if (value != null && limits[axis] !== undefined) {
        limits[axis] = Math.min(limits[axis] ?? Infinity, value);
      }
    }
    if (dir === root) return limits;
  }
}

/** The portable backend and its private Docker daemon share the worker's cgroup. */
export async function workerCapacity(
  daemon: Omit<DockerCapacity, "disk">,
  root = "/sys/fs/cgroup",
  proc = "/proc/self",
): Promise<Omit<DockerCapacity, "disk">> {
  const workerLimits =
    (await read(`${root}/cgroup.controllers`)) !== undefined
      ? await v2Limits(posix.resolve(root), proc)
      : await v1Limits(root);
  return {
    ...daemon,
    workerLimits,
    cpus: effective(daemon.cpus, workerLimits.cpus),
    memoryBytes: effective(daemon.memoryBytes, workerLimits.memoryBytes),
  };
}
