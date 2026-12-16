import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { PARENT_TMPDIR_ENV } from "../../tests/temp-sweep";
import {
  BLOCK_SIZE,
  defaultLockDir,
  leaseEntryPort,
  loopbackPortBindable,
} from "./seeded-entry-port-lease";

const START_BLOCK = 4_000;
const always = async () => true;
let lockDir: string;

beforeEach(async () => {
  lockDir = await mkdtemp(path.join(os.tmpdir(), "seeded-entry-port-lease-"));
});

afterEach(async () => {
  await rm(lockDir, { recursive: true, force: true });
});

describe("leaseEntryPort", () => {
  test("overlapping fixtures that start at the same candidate get distinct, non-overlapping blocks", async () => {
    const leases = await Promise.all(
      Array.from({ length: 4 }, () =>
        leaseEntryPort({ lockDir, startBlock: START_BLOCK, isBindable: always }),
      ),
    );
    const ports = leases.map((lease) => lease.port).sort((a, b) => a - b);
    expect(new Set(ports).size).toBe(4);
    for (let index = 1; index < ports.length; index++)
      expect(ports[index]! - ports[index - 1]!).toBeGreaterThanOrEqual(BLOCK_SIZE);
    expect(ports[0]).toBe(START_BLOCK * BLOCK_SIZE);
    await Promise.all(leases.map((lease) => lease.release()));
  });

  test("a lease held by another process keeps that block from this one", async () => {
    const script = `
      const { leaseEntryPort } = await import(${JSON.stringify(path.join(import.meta.dirname, "seeded-entry-port-lease.ts"))});
      const lease = await leaseEntryPort({ lockDir: ${JSON.stringify(lockDir)}, startBlock: ${START_BLOCK}, isBindable: async () => true });
      console.log(lease.port);
      await new Promise((resolve) => process.stdin.once("data", resolve));
      await lease.release();
    `;
    const child = Bun.spawn([process.execPath, "-e", script], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    try {
      const reader = child.stdout.getReader();
      const { value } = await reader.read();
      reader.releaseLock();
      const childPort = Number(new TextDecoder().decode(value).trim());
      expect(childPort).toBe(START_BLOCK * BLOCK_SIZE);

      const lease = await leaseEntryPort({ lockDir, startBlock: START_BLOCK, isBindable: always });
      expect(lease.port).toBe((START_BLOCK + 1) * BLOCK_SIZE);
      await lease.release();

      child.stdin.write("done\n");
      await child.stdin.end();
      expect(await child.exited).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill();
    }
    // The child released its block, so the first candidate is free again.
    const again = await leaseEntryPort({ lockDir, startBlock: START_BLOCK, isBindable: always });
    expect(again.port).toBe(START_BLOCK * BLOCK_SIZE);
    await again.release();
  });

  test("an entry port something already listens on is skipped and its lock dropped", async () => {
    const busy = START_BLOCK * BLOCK_SIZE;
    const lease = await leaseEntryPort({
      lockDir,
      startBlock: START_BLOCK,
      isBindable: async (port) => port !== busy,
    });
    expect(lease.port).toBe((START_BLOCK + 1) * BLOCK_SIZE);
    expect(existsSync(path.join(lockDir, `${busy}.lock`))).toBe(false);
    await lease.release();
  });

  test("a lock left behind by a killed run is skipped rather than deleted", async () => {
    const stale = path.join(lockDir, `${START_BLOCK * BLOCK_SIZE}.lock`);
    await writeFile(stale, JSON.stringify({ pid: fakePid(1) }));
    const lease = await leaseEntryPort({ lockDir, startBlock: START_BLOCK, isBindable: always });
    expect(lease.port).toBe((START_BLOCK + 1) * BLOCK_SIZE);
    expect(existsSync(stale)).toBe(true);
    await lease.release();
  });

  test("release removes the lock once and is idempotent", async () => {
    const lease = await leaseEntryPort({ lockDir, startBlock: START_BLOCK, isBindable: always });
    const lockPath = path.join(lockDir, `${lease.port}.lock`);
    expect(existsSync(lockPath)).toBe(true);
    await lease.release();
    await lease.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  test("gives up after the configured number of blocks", async () => {
    await expect(
      leaseEntryPort({
        lockDir,
        startBlock: START_BLOCK,
        attempts: 3,
        isBindable: async () => false,
      }),
    ).rejects.toThrow("No free seeded fixture entry port block");
  });
});

describe("defaultLockDir", () => {
  test("shares the host temporary directory, not a test process's private one", () => {
    expect(
      defaultLockDir({ [PARENT_TMPDIR_ENV]: "/host-tmp", TMPDIR: "/host-tmp/ork-test-tmp-1" }),
    ).toBe(path.join("/host-tmp", "orkestrator-seeded-entry-ports"));
    expect(defaultLockDir({})).toBe(path.join(os.tmpdir(), "orkestrator-seeded-entry-ports"));
  });
});

describe("loopbackPortBindable", () => {
  test("reports a port held on loopback as unavailable", async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    try {
      expect(await loopbackPortBindable(address.port)).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
