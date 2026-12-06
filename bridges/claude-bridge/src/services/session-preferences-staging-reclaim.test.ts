/**
 * Staging-file reclaim runs once per lock path per process and on contention,
 * not on every preference write (efficiency item 2006, B-2), and the lock and
 * durability every write relies on — the dispatch journal's included — are
 * unchanged.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeSessionPreferencesDir, setClaudeHomeForTesting } from "./claude-home.js";
import { resetProcessIdentityCacheForTesting } from "./process-identity.js";
import {
  recordedIdentity,
  spawnLiveOwner,
  stopLiveOwners,
} from "./process-identity-test-harness.js";
import {
  readSessionPreferences,
  setPreferenceLockTimeoutForTesting,
  stagingReclaimsForTesting,
  updateSessionPreferences,
} from "./session-preferences.js";

const SESSION_ID = "6f1c2c9e-8d55-4a8e-9f4f-6a2b1c3d4e5f";
let testHome = "";

function preferencePath(): string {
  return join(claudeSessionPreferencesDir(), `${SESSION_ID}.json`);
}

beforeEach(async () => {
  testHome = await mkdtemp(join(tmpdir(), "claude-preferences-reclaim-"));
  setClaudeHomeForTesting(testHome);
});

afterEach(async () => {
  setClaudeHomeForTesting(null);
  setPreferenceLockTimeoutForTesting(null);
  resetProcessIdentityCacheForTesting();
  await stopLiveOwners();
  await rm(testHome, { recursive: true, force: true });
});

describe("preference lock staging reclaim", () => {
  test("lists the directory on the first write of a path, not on every write", async () => {
    const before = stagingReclaimsForTesting();
    await updateSessionPreferences(SESSION_ID, { planMode: true });
    expect(stagingReclaimsForTesting()).toBe(before + 1);
    for (let index = 0; index < 5; index += 1) {
      await updateSessionPreferences(SESSION_ID, {
        shellTaskDetails: [{ toolUseId: `toolu_${index}`, command: `echo ${index}` }],
      });
    }
    expect(stagingReclaimsForTesting()).toBe(before + 1);
    expect((await readSessionPreferences(SESSION_ID))?.shellTaskDetails).toHaveLength(5);
  });

  test("a contended lock reclaims a dead writer's staging file", async () => {
    await updateSessionPreferences(SESSION_ID, { planMode: true });
    const lockPath = `${preferencePath()}.lock`;
    // A writer that died mid-publication left its staging file, and another
    // process holds the lock for a moment.
    const staging = `${lockPath}.${crypto.randomUUID()}.owner`;
    await writeFile(staging, "");
    const aged = new Date(Date.now() - 60_000);
    await utimes(staging, aged, aged);
    await writeFile(lockPath, "other process", "utf-8");
    const before = stagingReclaimsForTesting();
    const update = updateSessionPreferences(SESSION_ID, { planMode: false });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await rm(lockPath, { force: true });
    await update;
    expect(stagingReclaimsForTesting()).toBe(before + 1);
    await expect(stat(staging)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readSessionPreferences(SESSION_ID)).toEqual({ planMode: false });
  });

  test("a dispatch-journal write still waits for the same lock, and lands whole", async () => {
    // Past the first write, so the reclaim is skipped and only the lock is left.
    await updateSessionPreferences(SESSION_ID, { planMode: true });
    const owner = spawnLiveOwner();
    const lockPath = `${preferencePath()}.lock`;
    await writeFile(
      lockPath,
      JSON.stringify({
        token: "live",
        pid: owner.pid,
        instance: "another-bridge",
        ...recordedIdentity(owner),
      }),
    );
    setPreferenceLockTimeoutForTesting(50);
    await expect(
      updateSessionPreferences(SESSION_ID, {
        dispatchedRequestIds: ["request-1"],
        dispatchJournalComplete: true,
      }),
    ).rejects.toMatchObject({ code: "preference-lock-timeout" });
    expect(await readSessionPreferences(SESSION_ID)).toEqual({ planMode: true });

    await rm(lockPath, { force: true });
    setPreferenceLockTimeoutForTesting(null);
    await updateSessionPreferences(SESSION_ID, {
      dispatchedRequestIds: ["request-1"],
      dispatchJournalComplete: true,
    });
    // Written through rename: the file is the whole document and nothing else
    // (no temporary or lock file) is left beside it.
    expect(JSON.parse(await readFile(preferencePath(), "utf8"))).toEqual({
      planMode: true,
      dispatchedRequestIds: ["request-1"],
      dispatchJournalComplete: true,
    });
    await mkdir(claudeSessionPreferencesDir(), { recursive: true });
    expect(await readdir(claudeSessionPreferencesDir())).toEqual([`${SESSION_ID}.json`]);
  });
});
