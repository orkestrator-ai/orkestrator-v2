import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";

import type { ProcessUsageEnvironment } from "../environments/process-usage.js";
import { ProcessOwners, type OwnerSources, type ProcessFacts } from "./process-owners.js";
import {
  parseDarwinPs,
  parseLsofFolders,
  parseProcStat,
  programName,
  readBusyProcesses,
  systemProcessProbes,
  type ListedProcess,
} from "./processes.js";

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

const STARTED = Date.UTC(2027, 0, 1, 9);
const GONE = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const KEPT = "11111111-2222-4333-8444-555555555555";
const worktree = (id: string) => `site-20261231-101500-${id.replaceAll("-", "").slice(0, 12)}`;
const SELF = fakePid(1);

async function machine(options: {
  processes: Array<
    { cores: number; ppid?: number; name?: string } & ProcessFacts & { memory?: number }
  >;
  environments?: ProcessUsageEnvironment[];
  sources?: Partial<OwnerSources>;
}) {
  const root = await mkdtemp(path.join(tmpdir(), "processes-"));
  folders.push(root);
  const pidOf = (index: number) => fakePid(index + 10);
  const list = (elapsed: number): ListedProcess[] =>
    options.processes.map(({ cores, ppid, name, memory }, index) => ({
      pid: pidOf(index),
      ppid: ppid ?? 1,
      cpuMs: 50_000 + cores * elapsed,
      readAt: elapsed,
      startedAtMs: STARTED,
      memoryBytes: memory ?? 1_024,
      name: name ?? "worker",
    }));
  let reads = 0;
  const read = async () =>
    readBusyProcesses(
      await ProcessOwners.from({
        environments: options.environments ?? [],
        worktreeRoots: [root],
        profilesFolder: path.join(root, "profiles"),
        ...options.sources,
      }),
      {
        list: async () => list(reads++ === 0 ? 0 : 1_000),
        facts: async (pids) =>
          new Map(
            pids.flatMap((pid) => {
              const facts = options.processes.find((_, index) => pidOf(index) === pid);
              return facts ? [[pid, facts] as const] : [];
            }),
          ),
        wait: async () => undefined,
        selfPid: SELF,
      },
    );
  return { root, read, pidOf };
}

const environment = (more: Partial<ProcessUsageEnvironment> = {}): ProcessUsageEnvironment => ({
  id: KEPT,
  projectId: "p1",
  name: "checkout fix",
  status: "running",
  environmentType: "local",
  ...more,
});

describe("the busiest processes", () => {
  test("a full core for a deleted environment is listed with its start and the remark", async () => {
    const { read, pidOf } = await machine({
      processes: [
        { cores: 0.2 },
        {
          cores: 1,
          cwd: `/w/${worktree(GONE)}/apps (deleted)`,
          executable: "/usr/bin/node",
          args: ["node", "--token=secret", "/home/me/private.js"],
        },
      ],
    });
    const found = await read();
    expect(found![0]).toEqual({
      name: "node",
      pid: pidOf(1),
      startedAt: new Date(STARTED).toISOString(),
      coresUsed: 1,
      memoryBytes: 1_024,
      belongsTo: [{ kind: "environment", id: "aaaaaaaabbbb", name: null, state: "gone" }],
    });
    expect(found![1]!.belongsTo).toEqual([]);
    expect(JSON.stringify(found)).not.toMatch(/secret|private|\/w\/|site-|token/);
  });

  test("no name, whatever a process calls itself, carries arguments, folders or users", () => {
    expect(programName("node /srv/app.js --key=abc")).toBe("node");
    expect(programName("sshd: somebody@pts/0")).toBe("sshd");
    expect(programName("MainThread", "/opt/tools/bun (deleted)")).toBe("bun");
    expect(programName("claude", "/x/versions/2.1.3")).toBe("claude");
    expect(programName("/Users/me/run")).toBe("run");
    expect(programName("a\u0000b")).toBe("process");
    expect(programName("", "")).toBe("process");
  });

  test("at most ten, the busiest first, and idle ones not at all", async () => {
    const { read, pidOf } = await machine({
      processes: Array.from({ length: 14 }, (_, index) => ({ cores: index / 10 })),
    });
    const found = await read();
    expect(found).toHaveLength(10);
    expect(found!.map(({ pid }) => pid)).toEqual(
      Array.from({ length: 10 }, (_, index) => pidOf(13 - index)),
    );
  });

  test("one that started during the sample counts from its start, also on a reused pid", async () => {
    const pid = fakePid(50);
    const owners = await ProcessOwners.from({
      environments: [],
      worktreeRoots: [],
      profilesFolder: null,
    });
    let reads = 0;
    const entry = { pid, ppid: 1, memoryBytes: null, name: "cc" };
    const found = await readBusyProcesses(owners, {
      list: async () =>
        reads++ === 0
          ? [{ ...entry, cpuMs: 900_000, readAt: 0, startedAtMs: 1 }]
          : [{ ...entry, cpuMs: 40, readAt: 50, startedAtMs: 2 }],
      facts: async () => new Map(),
      wait: () => new Promise((resolve) => setTimeout(resolve, 50)),
      selfPid: SELF,
    });
    expect(found).toHaveLength(1);
    expect(found![0]!.coresUsed).toBeGreaterThan(0);
    expect(found![0]!.coresUsed).toBeLessThanOrEqual(0.9);
  });

  test("reads this machine without naming this test's folder or arguments", async () => {
    const owners = await ProcessOwners.from({
      environments: [],
      worktreeRoots: [],
      profilesFolder: null,
    });
    const found = await readBusyProcesses(owners, systemProcessProbes());
    if (process.platform !== "linux" && process.platform !== "darwin") {
      expect(found).toBeNull();
      return;
    }
    for (const entry of found!) {
      expect(Object.keys(entry).sort()).toEqual([
        "belongsTo",
        "coresUsed",
        "memoryBytes",
        "name",
        "pid",
        "startedAt",
      ]);
      expect(entry.name).not.toMatch(/[\s/@]/);
    }
  }, 15_000);
});

describe("whom a process belongs to", () => {
  const owner = async (
    facts: ProcessFacts,
    options: Partial<Parameters<typeof machine>[0]> = {},
  ) => {
    const { read } = await machine({ ...options, processes: [{ cores: 1, ...facts }] });
    return (await read())![0]!.belongsTo;
  };
  const kept = { kind: "environment", id: KEPT, name: "checkout fix", state: "exists" };
  const gone = { kind: "environment", id: GONE, name: null, state: "gone" };

  test("an environment it runs in, by folder, variable, recorded server or container", async () => {
    const container = "c".repeat(64);
    const environments = [
      environment({ worktreePath: "/w/kept", containerId: container.slice(0, 12) }),
    ];
    for (const facts of [
      { cwd: "/w/kept/src" },
      { executable: "/w/kept/node_modules/.bin/vite" },
      { cwd: "/", environmentId: KEPT },
      { containerId: container },
      { cwd: "/", args: ["tail", "--file=/w/kept/log"] },
    ])
      expect(await owner(facts, { environments })).toEqual([kept]);
    expect(await owner({ cwd: "/w/kept-not" }, { environments })).toEqual([]);
  });

  test("the process that started it decides when it says nothing itself", async () => {
    const { read } = await machine({
      environments: [environment({ worktreePath: "/w/kept" })],
      processes: [
        { cores: 1, cwd: "/", ppid: fakePid(11) },
        { cores: 0, cwd: "/w/kept" },
      ],
    });
    expect((await read())![0]!.belongsTo).toEqual([kept]);
  });

  test("a deleted environment is gone when only the variable is left", async () => {
    expect(await owner({ cwd: "/", environmentId: GONE })).toEqual([gone]);
  });

  test("a worktree that is still there is not called gone", async () => {
    const { root, read } = await machine({
      processes: [{ cores: 1, cwd: "/", environmentId: GONE }],
    });
    await mkdir(path.join(root, worktree(GONE)));
    // Files written after the deletion are not a worktree.
    expect((await read())![0]!.belongsTo).toEqual([gone]);
    await writeFile(path.join(root, worktree(GONE), ".git"), "gitdir: x");
    const again = await machine({
      processes: [{ cores: 1, cwd: "/", environmentId: GONE }],
      sources: { worktreeRoots: [root] },
    });
    expect((await again.read())![0]!.belongsTo).toEqual([{ ...gone, state: "not-recorded" }]);
  });

  test("a container of a deleted environment is gone, another Orkestrator's is not", async () => {
    const containerId = "d".repeat(64);
    const from = (ours: boolean) =>
      owner(
        { containerId },
        {
          sources: { containerEnvironment: async () => ({ environmentId: GONE, ours }) },
        },
      );
    expect(await from(true)).toEqual([gone]);
    expect(await from(false)).toEqual([{ ...gone, state: "not-recorded" }]);
    const failing = {
      containerEnvironment: async () => {
        throw new Error("no docker");
      },
    };
    expect(await owner({ containerId }, { sources: failing })).toEqual([]);
  });

  test("a test profile, by its folder or its worktrees, and one that was removed", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "profiles-"));
    folders.push(root);
    await mkdir(path.join(root, "qa"));
    await writeFile(path.join(root, "qa", "profile.json"), '{"worktreeDir":"/elsewhere/trees"}');
    const sources = { profilesFolder: root };
    const qa = { kind: "test-profile", id: "qa", name: null, state: "exists" };
    expect(await owner({ cwd: path.join(root, "qa", "data") }, { sources })).toEqual([qa]);
    // Its environments are not missing here.
    expect(await owner({ cwd: "/elsewhere/trees/a", environmentId: GONE }, { sources })).toEqual([
      qa,
    ]);
    expect(await owner({ cwd: path.join(root, "old", "data") }, { sources })).toEqual([
      { ...qa, id: "old", state: "gone" },
    ]);
  });

  test("what this backend runs for itself is Orkestrator's", async () => {
    const owners = await ProcessOwners.from({
      environments: [],
      worktreeRoots: [],
      profilesFolder: null,
    });
    const self = { pid: SELF, environmentId: GONE, cwd: "/" };
    const own = [{ kind: "orkestrator", id: null, name: null, state: "exists" }];
    expect(await owners.of([{ pid: fakePid(9), cwd: "/" }, self], SELF)).toEqual(own as never);
    expect(await owners.of([self], SELF)).toEqual(own as never);
  });
});

describe("the systems' own forms", () => {
  test("Linux: a name may hold spaces and parentheses", () => {
    const pid = fakePid(3);
    const fields = [
      "S",
      "7",
      ...Array(9).fill("0"),
      "150",
      "50",
      "0",
      "0",
      "20",
      "0",
      "1",
      "0",
      "300",
    ];
    expect(parseProcStat(`${pid} (a) b (c)) ${fields.join(" ")} 0 0`, 1_000, 5)).toEqual({
      pid,
      ppid: 7,
      cpuMs: 2_000,
      readAt: 5,
      startedAtMs: 4_000,
      memoryBytes: null,
      name: "a) b (c)",
    });
    expect(parseProcStat("", 1_000, 5)).toBeNull();
  });

  test("macOS: ps and lsof", () => {
    const text = [
      "  501     1   2048   1:02.50 Fri Jan  1 09:00:00 2027     /Applications/My App.app/Contents/MacOS/My App",
      "  502   501     10 1-02:03:04 Fri Jan  1 09:00:00 2027     /usr/bin/yes",
      "nonsense",
    ].join("\n");
    expect(parseDarwinPs(text, 3)).toEqual([
      {
        pid: 501,
        ppid: 1,
        cpuMs: 62_500,
        readAt: 3,
        startedAtMs: STARTED,
        memoryBytes: 2_048 * 1_024,
        name: "My",
      },
      expect.objectContaining({ pid: 502, cpuMs: 93_784_000, name: "yes" }),
    ]);
    expect(parseLsofFolders("p501\nfcwd\nn/w/kept\np502\nfcwd\nn/\n")).toEqual(
      new Map([
        [501, "/w/kept"],
        [502, "/"],
      ]),
    );
  });
});
