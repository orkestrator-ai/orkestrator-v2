import { afterEach, describe, expect, test } from "bun:test";
import { link, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createProcessOwnerLock } from "@orkestrator/protocol/node/process-owner-lock";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";

import { AGENT_TEST_AGENT_TOOLS_PORT_RANGE } from "../../electron/runtime-profile.js";
import {
  agentToolsPortClaimsDir,
  chooseAgentToolsPort,
  claimAgentToolsPort,
  releaseAgentToolsPortClaims,
  type AgentToolsPortOwner,
} from "./agent-tools-port-claims.js";
import { processStartTime } from "./profile-io.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function setup(options: { busy?: number[]; dead?: string[] } = {}) {
  const developmentRoot = await mkdtemp(path.join(os.tmpdir(), "ork-port-claims-"));
  roots.push(developmentRoot);
  const checked: number[] = [];
  const dead = new Set(options.dead ?? []);
  const owner = (profile: string, pid = 1000): AgentToolsPortOwner => ({
    profile,
    pid,
    startTime: 1,
  });
  const base = (profile: string) => ({
    developmentRoot,
    owner: owner(profile),
    // Never binds a real port: the range may be in use by real profiles.
    checkFree: async (port: number) => {
      checked.push(port);
      if (options.busy?.includes(port)) {
        throw new Error(`--agent-tools-port ${port} is already in use`);
      }
    },
    isLive: (holder: AgentToolsPortOwner) => !dead.has(holder.profile),
  });
  const claimFile = (port: number) =>
    path.join(agentToolsPortClaimsDir(developmentRoot), `${port}.json`);
  return { developmentRoot, base, checked, dead, claimFile };
}

const { first } = AGENT_TEST_AGENT_TOOLS_PORT_RANGE;

describe("--agent-tools-port auto", () => {
  test("takes the first unclaimed port and records the launcher that holds it", async () => {
    const s = await setup();
    expect(await chooseAgentToolsPort(s.base("a"))).toBe(first);
    expect(await chooseAgentToolsPort(s.base("b"))).toBe(first + 1);
    expect(JSON.parse(await readFile(s.claimFile(first), "utf8"))).toEqual({
      version: 1,
      port: first,
      profile: "a",
      pid: 1000,
      startTime: 1,
    });
    // No temporary or retired files are left behind.
    expect((await readdir(agentToolsPortClaimsDir(s.developmentRoot))).sort()).toEqual([
      `${first}.json`,
      `${first + 1}.json`,
    ]);
  });

  test("a profile restarting keeps its own port, and prefers its recorded one", async () => {
    const s = await setup();
    expect(await chooseAgentToolsPort(s.base("a"))).toBe(first);
    expect(await chooseAgentToolsPort(s.base("a"))).toBe(first);
    expect(await chooseAgentToolsPort({ ...s.base("b"), preferred: first + 4 })).toBe(first + 4);
    // A recorded port outside the range is not preferred.
    expect(await chooseAgentToolsPort({ ...s.base("c"), preferred: 40000 })).toBe(first + 1);
  });

  test("a stopped launcher's claim is replaced", async () => {
    const s = await setup();
    expect(await chooseAgentToolsPort(s.base("a"))).toBe(first);
    s.dead.add("a");
    expect(await chooseAgentToolsPort(s.base("b"))).toBe(first);
    expect(JSON.parse(await readFile(s.claimFile(first), "utf8")).profile).toBe("b");
  });

  test("an unreadable claim protects nothing", async () => {
    const s = await setup();
    await chooseAgentToolsPort(s.base("seed"));
    await writeFile(s.claimFile(first), "not json");
    expect(await chooseAgentToolsPort(s.base("b"))).toBe(first);
  });

  test("a port something listens on is skipped and not left claimed", async () => {
    const s = await setup({ busy: [first] });
    expect(await chooseAgentToolsPort(s.base("a"))).toBe(first + 1);
    expect(s.checked).toEqual([first, first + 1]);
    await expect(readFile(s.claimFile(first), "utf8")).rejects.toThrow();
  });

  test("an exhausted range refuses and names every port's reason", async () => {
    const range = { first, last: first + 2 };
    const s = await setup({ busy: [first + 2] });
    await chooseAgentToolsPort({ ...s.base("a"), range });
    await chooseAgentToolsPort({ ...s.base("b"), range });
    await expect(chooseAgentToolsPort({ ...s.base("c"), range })).rejects.toThrow(
      `--agent-tools-port auto found no free port in ${first}-${first + 2} (${first} claimed by a, ${first + 1} claimed by b, ${first + 2} in use)`,
    );
  });

  test("launchers choosing at the same time each get a different port", async () => {
    const s = await setup();
    const profiles = ["p1", "p2", "p3", "p4", "p5", "p6"];
    const ports = await Promise.all(profiles.map((name) => chooseAgentToolsPort(s.base(name))));
    expect(new Set(ports).size).toBe(profiles.length);
    for (const port of ports) {
      expect(port).toBeGreaterThanOrEqual(first);
      expect(port).toBeLessThan(first + profiles.length);
    }
  });

  /** Holds `port`'s retire lock the way another launcher checking its claim would. */
  function holdRetireLock(developmentRoot: string, port: number): () => void {
    const unlock = createProcessOwnerLock(
      agentToolsPortClaimsDir(developmentRoot),
      `retire-${port}`,
    )();
    expect(unlock).not.toBeNull();
    return unlock!;
  }

  test("a stale claim another launcher is retiring is skipped and left in place", async () => {
    const s = await setup();
    await chooseAgentToolsPort(s.base("old"));
    s.dead.add("old");
    const unlock = holdRetireLock(s.developmentRoot, first);
    try {
      expect(await chooseAgentToolsPort(s.base("new"))).toBe(first + 1);
      expect(JSON.parse(await readFile(s.claimFile(first), "utf8")).profile).toBe("old");
      // An exact request for that port says why instead of skipping it.
      await expect(claimAgentToolsPort({ ...s.base("other"), port: first })).rejects.toThrow(
        `--agent-tools-port ${first} has a stale claim another launcher is still retiring`,
      );
    } finally {
      unlock();
    }
    expect(await chooseAgentToolsPort(s.base("other"))).toBe(first);
  });

  test("a retire lock held by another process is honoured the same way", async () => {
    const s = await setup();
    await chooseAgentToolsPort(s.base("old"));
    s.dead.add("old");
    // A separate launcher process holds the port's retire lock until its stdin closes.
    const holder = Bun.spawn(
      [
        process.execPath,
        "-e",
        [
          'import { createProcessOwnerLock } from "@orkestrator/protocol/node/process-owner-lock";',
          "const unlock = createProcessOwnerLock(process.argv[1], process.argv[2])();",
          "if (!unlock) process.exit(3);",
          'console.log("locked");',
          "for await (const _ of Bun.stdin.stream()) {}",
          "unlock();",
        ].join("\n"),
        agentToolsPortClaimsDir(s.developmentRoot),
        `retire-${first}`,
      ],
      { cwd: import.meta.dir, stdin: "pipe", stdout: "pipe", stderr: "inherit" },
    );
    try {
      const reader = holder.stdout.getReader();
      const { value } = await reader.read();
      expect(new TextDecoder().decode(value)).toContain("locked");
      expect(await chooseAgentToolsPort(s.base("new"))).toBe(first + 1);
      expect(JSON.parse(await readFile(s.claimFile(first), "utf8")).profile).toBe("old");
    } finally {
      holder.stdin.end();
    }
    expect(await holder.exited).toBe(0);
    expect(await chooseAgentToolsPort(s.base("other"))).toBe(first);
  });

  test("a range whose every stale claim is being retired refuses and says so", async () => {
    const range = { first, last: first + 1 };
    const s = await setup();
    await chooseAgentToolsPort({ ...s.base("a"), range });
    await chooseAgentToolsPort({ ...s.base("b"), range });
    s.dead.add("a");
    s.dead.add("b");
    const unlocks = [
      holdRetireLock(s.developmentRoot, first),
      holdRetireLock(s.developmentRoot, first + 1),
    ];
    try {
      await expect(chooseAgentToolsPort({ ...s.base("c"), range })).rejects.toThrow(
        `--agent-tools-port auto found no free port in ${first}-${first + 1} (${first} being retired by another launcher, ${first + 1} being retired by another launcher)`,
      );
    } finally {
      for (const unlock of unlocks) unlock();
    }
  });

  test("a launcher that cannot release its own claim after a failed bind check says both", async () => {
    const s = await setup({ busy: [first] });
    const unlock = holdRetireLock(s.developmentRoot, first);
    try {
      await expect(claimAgentToolsPort({ ...s.base("a"), port: first })).rejects.toThrow(
        `Could not release this launcher's claim ${first}.json: another launcher held its retire lock after: --agent-tools-port ${first} is already in use`,
      );
    } finally {
      unlock();
    }
    // Once the lock is free the claim is released as usual.
    await expect(claimAgentToolsPort({ ...s.base("a"), port: first })).rejects.toThrow(
      `--agent-tools-port ${first} is already in use`,
    );
    await expect(readFile(s.claimFile(first), "utf8")).rejects.toThrow();
  });

  test("dev:reset leaves a claim another launcher is retiring to that launcher", async () => {
    const s = await setup();
    await chooseAgentToolsPort(s.base("gone"));
    const unlock = holdRetireLock(s.developmentRoot, first);
    try {
      expect(await releaseAgentToolsPortClaims(s.developmentRoot, "gone")).toBe(0);
      expect(JSON.parse(await readFile(s.claimFile(first), "utf8")).profile).toBe("gone");
    } finally {
      unlock();
    }
    expect(await releaseAgentToolsPortClaims(s.developmentRoot, "gone")).toBe(1);
    await expect(readFile(s.claimFile(first), "utf8")).rejects.toThrow();
  });

  test("launchers replacing the same stale claims at the same time each get a different port", async () => {
    const s = await setup();
    const { last } = AGENT_TEST_AGENT_TOOLS_PORT_RANGE;
    // Every port carries a claim from an earlier run whose launcher is gone.
    for (let port = first; port <= last; port += 1) {
      await chooseAgentToolsPort({ ...s.base(`old${port}`), range: { first: port, last: port } });
      s.dead.add(`old${port}`);
    }
    const profiles = ["p1", "p2", "p3", "p4", "p5", "p6"];
    const ports = await Promise.all(profiles.map((name) => chooseAgentToolsPort(s.base(name))));
    expect(new Set(ports).size).toBe(profiles.length);
    // Each launcher holds exactly the port it was given, no other claim names
    // it, and no temporary or retired file is left behind.
    const directory = agentToolsPortClaimsDir(s.developmentRoot);
    const names = (await readdir(directory)).sort();
    expect(names.every((name) => /^\d+\.json$/.test(name))).toBe(true);
    const holders = new Map<string, number[]>();
    for (const name of names) {
      const claim = JSON.parse(await readFile(path.join(directory, name), "utf8"));
      holders.set(claim.profile, [...(holders.get(claim.profile) ?? []), claim.port]);
    }
    profiles.forEach((name, index) => expect(holders.get(name)).toEqual([ports[index]!]));
  });

  // Another launcher's retire moves a fresh claim aside, finds it is not the
  // stale claim it read, and links it back. A launcher re-reading its claim in
  // between finds no file.
  async function moveClaimAside(file: string): Promise<() => Promise<void>> {
    const aside = `${file}.test.retired`;
    await rename(file, aside);
    return async () => {
      await link(aside, file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      await rm(aside, { force: true });
    };
  }

  test("a claim moved aside during the check and put back is kept", async () => {
    const s = await setup();
    let putBack: Promise<void> | undefined;
    const port = await chooseAgentToolsPort({
      ...s.base("a"),
      checkFree: async (port) => {
        s.checked.push(port);
        if (s.checked.length > 1) return;
        const restore = await moveClaimAside(s.claimFile(port));
        putBack = new Promise((resolve) => setTimeout(resolve, 20)).then(restore);
      },
    });
    await putBack;
    expect(port).toBe(first);
    expect(s.checked).toEqual([first]);
    expect(await readdir(agentToolsPortClaimsDir(s.developmentRoot))).toEqual([`${first}.json`]);
    expect(JSON.parse(await readFile(s.claimFile(first), "utf8")).profile).toBe("a");
  });

  test("a claim moved aside and put back only later is published again, not stranded", async () => {
    const s = await setup();
    let restore: (() => Promise<void>) | undefined;
    const checkFree = async (port: number) => {
      s.checked.push(port);
      if (restore) {
        // The other launcher's link-back arrives after this one gave up waiting.
        await restore();
        restore = undefined;
        return;
      }
      if (s.checked.length === 1) restore = await moveClaimAside(s.claimFile(port));
    };
    expect(await chooseAgentToolsPort({ ...s.base("a"), checkFree })).toBe(first);
    expect(await readdir(agentToolsPortClaimsDir(s.developmentRoot))).toEqual([`${first}.json`]);
    expect(JSON.parse(await readFile(s.claimFile(first), "utf8")).profile).toBe("a");

    // An exact port is kept the same way instead of being refused.
    s.checked.length = 0;
    expect(await claimAgentToolsPort({ ...s.base("b"), port: first + 3, checkFree })).toBe(
      first + 3,
    );
    expect(JSON.parse(await readFile(s.claimFile(first + 3), "utf8")).profile).toBe("b");
  });

  // A launcher from an older commit takes no retire lock: it moves the claim
  // aside between this launcher's locked read and its unlink.
  test("a stale claim an older launcher moves aside and puts back is still retired", async () => {
    const s = await setup();
    await chooseAgentToolsPort(s.base("old"));
    s.dead.add("old");
    let putBack: Promise<void> | undefined;
    const port = await chooseAgentToolsPort({
      ...s.base("new"),
      beforeRetireUnlink: async (file) => {
        if (putBack) return;
        const restore = await moveClaimAside(file);
        putBack = new Promise((resolve) => setTimeout(resolve, 20)).then(restore);
      },
    });
    await putBack;
    expect(port).toBe(first);
    expect(await readdir(agentToolsPortClaimsDir(s.developmentRoot))).toEqual([`${first}.json`]);
    expect(JSON.parse(await readFile(s.claimFile(first), "utf8")).profile).toBe("new");
  });

  test("a stale claim an older launcher removes during retirement is replaced, not an error", async () => {
    const s = await setup();
    await claimAgentToolsPort({ ...s.base("old"), port: first + 2 });
    s.dead.add("old");
    let removed = false;
    const port = await claimAgentToolsPort({
      ...s.base("new"),
      port: first + 2,
      beforeRetireUnlink: async (file) => {
        if (removed) return;
        removed = true;
        // The older launcher found it stale too and keeps it removed.
        await rm(file);
      },
    });
    expect(port).toBe(first + 2);
    expect(removed).toBe(true);
    expect(await readdir(agentToolsPortClaimsDir(s.developmentRoot))).toEqual([
      `${first + 2}.json`,
    ]);
    expect(JSON.parse(await readFile(s.claimFile(first + 2), "utf8")).profile).toBe("new");
  });

  test("a launcher's own claim an older launcher moves aside and puts back is still released", async () => {
    const s = await setup({ busy: [first] });
    let putBack: Promise<void> | undefined;
    const port = await chooseAgentToolsPort({
      ...s.base("a"),
      beforeRetireUnlink: async (file) => {
        if (putBack) return;
        const restore = await moveClaimAside(file);
        putBack = new Promise((resolve) => setTimeout(resolve, 20)).then(restore);
      },
    });
    await putBack;
    expect(port).toBe(first + 1);
    // The busy port is not left claimed by a launcher that moved on.
    await expect(readFile(s.claimFile(first), "utf8")).rejects.toThrow();
    expect(await readdir(agentToolsPortClaimsDir(s.developmentRoot))).toEqual([
      `${first + 1}.json`,
    ]);
  });

  test("the default liveness check follows the launcher's PID and start time", async () => {
    const s = await setup();
    const { isLive: _injected, ...base } = s.base("x");
    const startTime = processStartTime(process.pid);
    expect(startTime).not.toBeNull();
    await chooseAgentToolsPort({
      ...base,
      owner: { profile: "live", pid: process.pid, startTime: startTime! },
    });
    await chooseAgentToolsPort({
      ...base,
      owner: { profile: "gone", pid: fakePid(7500), startTime: 1 },
    });
    // The live launcher's claim holds; the gone one's is replaced.
    expect(await chooseAgentToolsPort(base)).toBe(first + 1);
  });
});

test("the default liveness check takes a recorded identity over the start time", async () => {
  const s = await setup();
  const { isLive: _injected, ...base } = s.base("x");
  // This process's own PID and start time, but another process's identity.
  await chooseAgentToolsPort({
    ...base,
    owner: {
      profile: "gone",
      pid: process.pid,
      startTime: processStartTime(process.pid)!,
      identity: "0f1e2d3c-4b5a-4678-9abc-def012345678:1",
    },
  });
  expect(await chooseAgentToolsPort(base)).toBe(first);
});

describe("--agent-tools-port <n> claims", () => {
  test("refuses a port another running profile has claimed", async () => {
    const s = await setup();
    expect(await claimAgentToolsPort({ ...s.base("a"), port: first + 3 })).toBe(first + 3);
    await expect(claimAgentToolsPort({ ...s.base("b"), port: first + 3 })).rejects.toThrow(
      `--agent-tools-port ${first + 3} is claimed by the running profile a`,
    );
    // An automatic choice also steps around it.
    expect(await chooseAgentToolsPort({ ...s.base("c"), preferred: first + 3 })).toBe(first);
    s.dead.add("a");
    expect(await claimAgentToolsPort({ ...s.base("b"), port: first + 3 })).toBe(first + 3);
  });

  test("a busy port keeps the bind check's own error", async () => {
    const s = await setup({ busy: [first] });
    await expect(claimAgentToolsPort({ ...s.base("a"), port: first })).rejects.toThrow(
      `--agent-tools-port ${first} is already in use`,
    );
  });
});
