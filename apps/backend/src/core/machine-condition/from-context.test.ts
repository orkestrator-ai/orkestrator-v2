import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { CommandContext } from "../commands/context.js";
import { createMachineCondition } from "./from-context.js";

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

test("reads this machine from a backend's own records, for folders not made yet too", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "machine-condition-"));
  folders.push(dataDir);
  const condition = createMachineCondition({
    worktreeDir: path.join(dataDir, "workspaces"),
    storage: { getDataDir: () => dataDir, readEnvironmentsSnapshot: async () => [] },
  } as unknown as CommandContext);
  await condition.sampleDisks();
  const [machine, processes] = await Promise.all([condition.read(), condition.processes()]);
  expect(machine.canRun.map(({ name }) => name)).toContain("docker buildx");
  expect(machine.disks).toHaveLength(1);
  expect(machine.disks[0]).toMatchObject({
    holds: ["data", "environments"],
    freeBytes: expect.any(Number),
  });
  expect(machine.pauses.map(({ window }) => window)).toEqual(["5m", "1h"]);
  if (process.platform === "linux") expect(Array.isArray(processes)).toBe(true);
  // No folder of this machine is named anywhere in it.
  expect(JSON.stringify([machine, processes])).not.toContain(dataDir);
}, 20_000);
