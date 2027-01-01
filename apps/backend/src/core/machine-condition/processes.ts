import { readdir, readFile, readlink } from "node:fs/promises";
import type { BusyProcess } from "@orkestrator/protocol/contract/domains/nodes";
import { MACHINE_CONDITION_BOUNDS } from "@orkestrator/protocol/contract/domains/nodes/diagnostics-bounds";

import { mapWithConcurrency } from "../environments/process-usage.js";
import { runCommand } from "../shell.js";
import { within } from "./remembered.js";
import type { ProcessFacts, ProcessOwners } from "./process-owners.js";

/**
 * The processes that use the processor most right now, measured over a short
 * sample. Arguments, folders and environment variables are read only to tell
 * whom a process belongs to; none of them is in the answer.
 */

export const PROCESS_SAMPLE_MS = 1_000;
const MAX_ANCESTORS = 24;
const FACTS_TIMEOUT_MS = 1_500;
/** `USER_HZ`, which Linux fixes at 100 on every architecture Orkestrator runs on. */
const TICKS_PER_SECOND = 100;
/** Less than this is not what keeps a machine busy. */
const LEAST_CORES = 0.01;

export interface ListedProcess {
  pid: number;
  ppid: number;
  /** Processor time used since it started. */
  cpuMs: number;
  /** When `cpuMs` was read, on a clock that only moves forward. */
  readAt: number;
  startedAtMs: number | null;
  memoryBytes: number | null;
  /** The program's file name or what the system calls it. */
  name: string;
}

export interface ProcessProbes {
  list: () => Promise<ListedProcess[]>;
  /** What tells whom these belong to, and the better name where there is one. */
  facts: (pids: readonly number[]) => Promise<ReadonlyMap<number, ProcessFacts>>;
  memory?: (pid: number) => Promise<number | null>;
  wait: (ms: number) => Promise<void>;
  selfPid: number;
}

/**
 * A file name only. A process can call itself anything, its whole command line
 * included, so everything from the first space or colon on is dropped.
 */
export function programName(reported: string, executable?: string | null): string {
  const base = (text: string) =>
    text
      .replace(/ \(deleted\)$/, "")
      .split("/")
      .at(-1)!;
  const file = executable ? base(executable) : "";
  // Some programs are installed under a file named after their version.
  const name = file && !/^v?\d+(?:\.\d+)+/.test(file) ? file : base(reported.split(/[\s:=]/)[0]!);
  return /^[\w.+()[\]-]{1,64}$/.test(name) ? name : "process";
}

/** `/proc/<pid>/stat`. The name sits in parentheses and may hold anything. */
export function parseProcStat(
  text: string,
  bootedAtMs: number | null,
  readAt: number,
): ListedProcess | null {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const fields = text.slice(close + 2).split(" ");
  const figure = (field: number) => Number(fields[field - 3]);
  const [pid, ppid, user, system, started] = [
    Number(text.slice(0, open)),
    figure(4),
    figure(14),
    figure(15),
    figure(22),
  ] as const;
  if (![pid, ppid, user, system, started].every(Number.isFinite)) return null;
  return {
    pid,
    ppid,
    cpuMs: ((user + system) * 1_000) / TICKS_PER_SECOND,
    readAt,
    startedAtMs: bootedAtMs === null ? null : bootedAtMs + (started * 1_000) / TICKS_PER_SECOND,
    memoryBytes: null,
    name: text.slice(open + 1, close),
  };
}

async function listLinux(): Promise<ListedProcess[]> {
  const [names, system] = await Promise.all([readdir("/proc"), readFile("/proc/stat", "utf8")]);
  const booted = /^btime (\d+)$/m.exec(system)?.[1];
  const bootedAtMs = booted ? Number(booted) * 1_000 : null;
  const pids = names.filter((name) => /^\d+$/.test(name));
  const listed = await mapWithConcurrency(pids, 32, async (pid) => {
    // A process that ends in between is left out.
    const text = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
    return parseProcStat(text, bootedAtMs, performance.now());
  });
  return listed.filter((entry) => entry !== null);
}

const ENVIRONMENT_ID = /(?:^|\0)ORKESTRATOR_ENVIRONMENT_ID=([\w-]{1,128})(?=\0|$)/;

async function linuxFacts(pids: readonly number[]): Promise<ReadonlyMap<number, ProcessFacts>> {
  const read = (pid: number, file: string) =>
    readFile(`/proc/${pid}/${file}`, "utf8").catch(() => "");
  const link = (pid: number, file: string) => readlink(`/proc/${pid}/${file}`).catch(() => null);
  const facts = await mapWithConcurrency(pids, 16, async (pid) => {
    // Reading a stuck process's command line can hang; the others still count.
    const found = await within<ProcessFacts>(
      FACTS_TIMEOUT_MS,
      async () => {
        const [cwd, executable, command, cgroup, environment] = await Promise.all([
          link(pid, "cwd"),
          link(pid, "exe"),
          read(pid, "cmdline"),
          read(pid, "cgroup"),
          read(pid, "environ"),
        ]);
        return {
          cwd,
          executable,
          args: command.split("\0").filter(Boolean),
          containerId: /[0-9a-f]{64}/.exec(cgroup)?.[0] ?? null,
          environmentId: ENVIRONMENT_ID.exec(environment)?.[1] ?? null,
        };
      },
      {},
    );
    return [pid, found] as const;
  });
  return new Map(facts);
}

async function linuxMemory(pid: number): Promise<number | null> {
  const status = await readFile(`/proc/${pid}/status`, "utf8").catch(() => "");
  const kilobytes = /^VmRSS:\s+(\d+) kB$/m.exec(status)?.[1];
  return kilobytes ? Number(kilobytes) * 1_024 : null;
}

const PS_TIMEOUT_MS = 2_000;
const posixEnv = () => ({ ...process.env, LC_ALL: "C", TZ: "UTC" });

/** `ps -axo pid=,ppid=,rss=,time=,lstart=,comm=` on macOS. */
export function parseDarwinPs(text: string, readAt: number): ListedProcess[] {
  return text.split("\n").flatMap((line) => {
    const match =
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\s+\w{3}\s+(\w{3}\s+\d+\s+[\d:]{8}\s+\d{4})\s+(.+)$/.exec(
        line,
      );
    if (!match) return [];
    const [, pid, ppid, rss, days, hours, minutes, seconds, started, command] = match;
    const startedAtMs = Date.parse(`${started} UTC`);
    return [
      {
        pid: Number(pid),
        ppid: Number(ppid),
        cpuMs:
          (((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) * 60 +
            Number(seconds)) *
          1_000,
        readAt,
        startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : null,
        memoryBytes: Number(rss) * 1_024,
        // The whole path, which may hold spaces.
        name: command!.split("/").at(-1)!.split(" ")[0]!,
      },
    ];
  });
}

/** `lsof -Fpn` for working folders: `p<pid>`, then `n<folder>`. */
export function parseLsofFolders(text: string): Map<number, string> {
  const folders = new Map<number, string>();
  let pid = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n/") && pid) folders.set(pid, line.slice(1));
  }
  return folders;
}

async function darwinFacts(pids: readonly number[]): Promise<ReadonlyMap<number, ProcessFacts>> {
  if (!pids.length) return new Map();
  const ask = (command: string, args: string[]) =>
    runCommand(command, args, {
      timeoutMs: PS_TIMEOUT_MS,
      env: posixEnv(),
      maxOutputBytes: 4 * 1024 * 1024,
    }).then(
      ({ stdout }) => stdout,
      // `lsof` ends with an error when one of the processes is gone.
      (error: unknown) => String((error as { stdout?: unknown } | null)?.stdout ?? ""),
    );
  const [folders, commands] = await Promise.all([
    ask("/usr/sbin/lsof", ["-nP", "-a", "-d", "cwd", "-p", pids.join(","), "-Fpn"]),
    ask("ps", ["-ww", "-o", "pid=,args=", "-p", pids.join(",")]),
  ]);
  const cwd = parseLsofFolders(folders);
  const facts = new Map<number, ProcessFacts>(
    pids.map((pid) => [pid, { cwd: cwd.get(pid) ?? null }]),
  );
  for (const line of commands.split("\n")) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    const known = match && facts.get(Number(match[1]));
    if (known) facts.set(Number(match[1]), { ...known, args: match[2]!.split(" ") });
  }
  return facts;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function systemProcessProbes(): ProcessProbes | null {
  if (process.platform === "linux")
    return { list: listLinux, facts: linuxFacts, memory: linuxMemory, wait, selfPid: process.pid };
  if (process.platform !== "darwin") return null;
  return {
    list: async () => {
      const { stdout } = await runCommand("ps", ["-axo", "pid=,ppid=,rss=,time=,lstart=,comm="], {
        timeoutMs: PS_TIMEOUT_MS,
        env: posixEnv(),
        maxOutputBytes: 4 * 1024 * 1024,
      });
      return parseDarwinPs(stdout, performance.now());
    },
    facts: darwinFacts,
    wait,
    selfPid: process.pid,
  };
}

/** The process and everything that started it, nearest first. */
function lineage(pid: number, parents: ReadonlyMap<number, number>): number[] {
  const line = [pid];
  for (let at = parents.get(pid); at && at > 1 && !line.includes(at); at = parents.get(at)) {
    line.push(at);
    if (line.length > MAX_ANCESTORS) break;
  }
  return line;
}

/** The busiest first. Null where this system cannot be asked. */
export async function readBusyProcesses(
  owners: ProcessOwners,
  probes: ProcessProbes | null = systemProcessProbes(),
): Promise<BusyProcess[] | null> {
  if (!probes) return null;
  const before = new Map((await probes.list()).map((entry) => [entry.pid, entry]));
  const startedAt = performance.now();
  await probes.wait(PROCESS_SAMPLE_MS);
  const after = await probes.list();
  const waited = performance.now() - startedAt;
  if (!after.length) return null;
  const busiest = after
    .map((entry) => {
      const then = before.get(entry.pid);
      // The same pid can name another process by now.
      const same = then?.startedAtMs === entry.startedAtMs ? then : undefined;
      const elapsed = same ? entry.readAt - same.readAt : waited;
      const used = entry.cpuMs - (same?.cpuMs ?? 0);
      return { ...entry, cores: elapsed > 0 ? used / elapsed : 0 };
    })
    .filter(({ cores }) => cores >= LEAST_CORES)
    .sort((left, right) => right.cores - left.cores || left.pid - right.pid)
    .slice(0, MACHINE_CONDITION_BOUNDS.processes);
  const parents = new Map(after.map(({ pid, ppid }) => [pid, ppid]));
  const lines = new Map(busiest.map(({ pid }) => [pid, lineage(pid, parents)]));
  const facts = await probes.facts([...new Set([...lines.values()].flat())]);
  return Promise.all(
    busiest.map(async (entry): Promise<BusyProcess> => ({
      name: programName(entry.name, facts.get(entry.pid)?.executable),
      pid: entry.pid,
      startedAt: entry.startedAtMs === null ? null : new Date(entry.startedAtMs).toISOString(),
      coresUsed: Math.round(entry.cores * 100) / 100,
      memoryBytes: entry.memoryBytes ?? (await probes.memory?.(entry.pid)) ?? null,
      belongsTo: await owners.of(
        lines.get(entry.pid)!.map((pid) => ({ pid, ...facts.get(pid) })),
        probes.selfPid,
      ),
    })),
  );
}
