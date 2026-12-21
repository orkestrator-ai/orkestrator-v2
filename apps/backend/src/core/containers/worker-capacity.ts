import { readFile } from "node:fs/promises";
import type { DockerCapacity } from "@orkestrator/protocol/container-resources";

type Limit = number | null | undefined;

function count(raw: string | undefined): Limit {
  if (raw === "max") return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function effective(total: number | null, limit: Limit): number | null {
  if (limit === undefined || total === null) return null;
  return limit === null ? total : Math.min(total, limit);
}

/**
 * The portable backend and its private Docker daemon share the worker's
 * cgroup. Docker info can report the whole VM even when all environments
 * together have only a fraction of it. Never use a desktop backend's own
 * cgroup for a separate Docker daemon.
 */
export async function workerCapacity(
  daemon: Omit<DockerCapacity, "disk">,
  root = "/sys/fs/cgroup",
): Promise<Omit<DockerCapacity, "disk">> {
  const read = async (file: string) =>
    readFile(`${root}/${file}`, "utf8").then(
      (value) => value.trim(),
      () => undefined,
    );
  const v2 = (await read("cgroup.controllers")) !== undefined;
  const [cpu, memory, processes] = await Promise.all([
    v2
      ? read("cpu.max")
      : Promise.all([read("cpu/cpu.cfs_quota_us"), read("cpu/cpu.cfs_period_us")]).then(
          ([quota, period]) => `${quota === "-1" ? "max" : quota} ${period}`,
        ),
    read(v2 ? "memory.max" : "memory/memory.limit_in_bytes"),
    read(v2 ? "pids.max" : "pids/pids.max"),
  ]);
  const [quotaText, periodText] = cpu?.split(/\s+/) ?? [];
  const quota = count(quotaText);
  const period = count(periodText);
  const cpus = quota === null ? null : quota && period ? quota / period : undefined;
  // v1's unlimited sentinel is LONG_MAX rounded down to the page size.
  const memoryBytes = !v2 && Number(memory) >= 2 ** 60 ? null : count(memory);
  return {
    ...daemon,
    workerLimits: { cpus, memoryBytes, pids: count(processes) },
    cpus: effective(daemon.cpus, cpus),
    memoryBytes: effective(daemon.memoryBytes, memoryBytes),
  };
}
