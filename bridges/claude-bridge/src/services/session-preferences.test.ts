import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as filesystem from "node:fs/promises";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { claudeHome, claudeSessionPreferencesDir, setClaudeHomeForTesting } from "./claude-home.js";
import { BRIDGE_INSTANCE_ID, resetProcessIdentityCacheForTesting } from "./process-identity.js";
import {
  exitedChildPid,
  HAS_PROC,
  HAS_PS,
  recordedIdentity,
  spawnLiveOwner,
  stopLiveOwners,
} from "./process-identity-test-harness.js";
import {
  deleteSessionPreferences,
  MAX_DISPATCHED_REQUEST_IDS,
  readSessionPreferences,
  sessionPreferencesUnavailable,
  setBeforeOwnedFilePublishForTesting,
  setPreferenceLockTimeoutForTesting,
  updateSessionPreferences,
} from "./session-preferences.js";

const SESSION_ID = "123e4567-e89b-42d3-a456-426614174000";
const OTHER_SESSION_ID = "123e4567-e89b-42d3-a456-426614174001";

let testHome = "";

function preferencePath(sessionId = SESSION_ID): string {
  return join(claudeSessionPreferencesDir(), `${sessionId.toLowerCase()}.json`);
}

describe("session preferences", () => {
  beforeEach(async () => {
    testHome = await mkdtemp(join(tmpdir(), "claude-preferences-"));
    setClaudeHomeForTesting(testHome);
  });

  afterEach(async () => {
    setClaudeHomeForTesting(null);
    setPreferenceLockTimeoutForTesting(null);
    setBeforeOwnedFilePublishForTesting(null);
    resetProcessIdentityCacheForTesting();
    await stopLiveOwners();
    await rm(testHome, { recursive: true, force: true });
  });

  test("resolves the bridge-owned directory beneath the configured Claude home", () => {
    expect(claudeSessionPreferencesDir()).toBe(
      join(testHome, ".claude", "orkestrator", "session-preferences"),
    );
  });

  test("resetting the test override restores the operating-system home", () => {
    setClaudeHomeForTesting(null);
    expect(claudeHome()).toBe(homedir());
    setClaudeHomeForTesting(testHome);
  });

  test("an update can depend on what the file holds, read under the lock", async () => {
    await updateSessionPreferences(SESSION_ID, { planMode: true });
    // Queued together: the function must see the write queued before it.
    await Promise.all([
      updateSessionPreferences(SESSION_ID, { dispatchedRequestIds: ["first"] }),
      updateSessionPreferences(SESSION_ID, (stored) => ({
        dispatchedRequestIds: [...(stored.dispatchedRequestIds ?? []), "second"],
      })),
    ]);
    expect(await readSessionPreferences(SESSION_ID)).toEqual({
      planMode: true,
      dispatchedRequestIds: ["first", "second"],
    });
  });

  test("keeps a turn failure's own time only when no prompt owns it", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    const failedTurn = { id: "turn", occurredAt: at };
    for (const [stored, expected] of [
      [
        { error: "x", failedAt: at },
        { error: "x", failedAt: at },
      ],
      [{ error: "x", failedAt: "soon" }, { error: "x" }],
      [
        { error: "x", failedTurn, failedAt: at },
        { error: "x", failedTurn },
      ],
    ] as const) {
      await updateSessionPreferences(SESSION_ID, { turnFailure: stored });
      expect((await readSessionPreferences(SESSION_ID))?.turnFailure).toEqual(expected);
    }
  });

  test("accepts only canonical UUID-shaped ids and normalizes filename case", async () => {
    await updateSessionPreferences(SESSION_ID.toUpperCase(), {
      planMode: true,
    });
    await updateSessionPreferences("../outside", { planMode: false });
    await updateSessionPreferences(`${SESSION_ID}/nested`, {
      planMode: false,
    });

    expect(await readdir(claudeSessionPreferencesDir())).toEqual([`${SESSION_ID}.json`]);
    expect(await readSessionPreferences(SESSION_ID)).toEqual({
      planMode: true,
    });
    expect(await readSessionPreferences("../outside")).toBeUndefined();
  });

  test("clearing the last transient marker removes the empty preference file", async () => {
    await updateSessionPreferences(SESSION_ID, {
      turnInFlight: { bridgeInstanceId: "fixture", pid: process.pid, startedAt: 1 },
    });
    expect((await readSessionPreferences(SESSION_ID))?.turnInFlight).toBeDefined();
    await updateSessionPreferences(SESSION_ID, { turnInFlight: undefined });
    expect(await readSessionPreferences(SESSION_ID)).toBeUndefined();
    expect(await readdir(claudeSessionPreferencesDir())).not.toContain(`${SESSION_ID}.json`);
  });

  test("clearing a transient marker preserves a concurrent real preference, including false", async () => {
    await Promise.all([
      updateSessionPreferences(SESSION_ID, { turnInFlight: undefined }),
      updateSessionPreferences(SESSION_ID, { planMode: false }),
    ]);
    expect(await readSessionPreferences(SESSION_ID)).toEqual({ planMode: false });
    await updateSessionPreferences(SESSION_ID, { turnInFlight: undefined });
    expect(await readSessionPreferences(SESSION_ID)).toEqual({ planMode: false });
  });

  test("returns undefined only for missing files and fails closed for malformed files", async () => {
    expect(await readSessionPreferences(SESSION_ID)).toBeUndefined();

    await mkdir(claudeSessionPreferencesDir(), { recursive: true });
    for (const raw of ["{", "[]", "null", '"plan"', "1"]) {
      await writeFile(preferencePath(), raw, "utf-8");
      expect(await readSessionPreferences(SESSION_ID)).toEqual({
        planMode: true,
      });
    }
  });

  test("fails closed when the preference path is unreadable", async () => {
    await mkdir(preferencePath(), { recursive: true });
    const preferences = await readSessionPreferences(SESSION_ID);
    expect(preferences).toEqual({
      planMode: true,
    });
    expect(sessionPreferencesUnavailable(preferences)).toBe(true);
  });

  test("filters, trims, deduplicates, and caps request ids from disk", async () => {
    await mkdir(claudeSessionPreferencesDir(), { recursive: true });
    const validIds = Array.from(
      { length: MAX_DISPATCHED_REQUEST_IDS + 4 },
      (_, index) => `request-${index}`,
    );
    await writeFile(
      preferencePath(),
      JSON.stringify({
        planMode: false,
        dispatchedRequestIds: [
          null,
          "",
          "   ",
          "duplicate",
          " duplicate ",
          "x".repeat(201),
          ...validIds,
        ],
      }),
      "utf-8",
    );

    const result = await readSessionPreferences(SESSION_ID);
    expect(result?.planMode).toBe(false);
    expect(result?.dispatchedRequestIds).toHaveLength(MAX_DISPATCHED_REQUEST_IDS);
    expect(result?.dispatchedRequestIds).toEqual(validIds.slice(-MAX_DISPATCHED_REQUEST_IDS));
  });

  test("keeps a well-formed steer journal and ignores malformed entries", async () => {
    await mkdir(claudeSessionPreferencesDir(), { recursive: true });
    await writeFile(
      preferencePath(),
      JSON.stringify({
        planMode: false,
        steerJournal: [
          { requestId: "bad" },
          {
            requestId: "steer-1",
            inputDigest: "a".repeat(64),
            expectedRunId: "7",
            state: "dispatched",
            createdAt: 1,
          },
        ],
      }),
      "utf-8",
    );

    expect(await readSessionPreferences(SESSION_ID)).toEqual({
      planMode: false,
      steerJournal: [
        {
          requestId: "steer-1",
          inputDigest: "a".repeat(64),
          expectedRunId: "7",
          state: "dispatched",
          createdAt: 1,
        },
      ],
    });
  });

  test("fails closed for an incorrectly typed plan mode", async () => {
    await mkdir(claudeSessionPreferencesDir(), { recursive: true });
    await writeFile(
      preferencePath(),
      JSON.stringify({
        planMode: "yes",
        dispatchedRequestIds: "request-1",
        futurePreference: true,
      }),
      "utf-8",
    );

    const preferences = await readSessionPreferences(SESSION_ID);
    expect(preferences).toEqual({
      planMode: true,
    });
    expect(sessionPreferencesUnavailable(preferences)).toBe(true);
    await expect(
      updateSessionPreferences(SESSION_ID, {
        dispatchedRequestIds: ["request-2"],
      }),
    ).rejects.toThrow("refusing to overwrite the durable prompt journal");
  });

  test("keeps a well-formed client session alias", async () => {
    const alias = `session-client-${"0123456789abcdef".repeat(2)}`;
    await updateSessionPreferences(SESSION_ID, {
      clientSessionBridgeId: alias,
    });

    expect(await readSessionPreferences(SESSION_ID)).toEqual({
      clientSessionBridgeId: alias,
    });
  });

  test("fails closed for a malformed client session alias", async () => {
    await mkdir(claudeSessionPreferencesDir(), { recursive: true });
    const malformedAliases: unknown[] = [
      null,
      42,
      true,
      { id: `session-client-${"a".repeat(32)}` },
      "",
      "session-client-",
      `session-${SESSION_ID}`,
      // One hex digit short, one too long, and the uppercase form: the alias is
      // decoded back into a filename-bound SDK id, so only the canonical shape
      // may be trusted.
      `session-client-${"a".repeat(31)}`,
      `session-client-${"a".repeat(33)}`,
      `session-client-${"A".repeat(32)}`,
    ];

    for (const clientSessionBridgeId of malformedAliases) {
      await writeFile(
        preferencePath(),
        JSON.stringify({
          clientSessionBridgeId,
          planMode: false,
          dispatchedRequestIds: ["request-1"],
        }),
        "utf-8",
      );

      const preferences = await readSessionPreferences(SESSION_ID);
      expect(preferences).toEqual({ planMode: true });
      expect(sessionPreferencesUnavailable(preferences)).toBe(true);
    }

    // Rejecting the alias discards the whole document, so the dispatch journal
    // beside it is unknown and a later write must refuse rather than replace it
    // with one that has forgotten every accepted prompt.
    await expect(updateSessionPreferences(SESSION_ID, { planMode: false })).rejects.toThrow(
      "refusing to overwrite the durable prompt journal",
    );
  });

  test("merges fields and serializes concurrent updates to one session", async () => {
    await Promise.all([
      updateSessionPreferences(SESSION_ID, { planMode: true }),
      updateSessionPreferences(SESSION_ID.toUpperCase(), {
        dispatchedRequestIds: ["request-1"],
      }),
    ]);

    expect(await readSessionPreferences(SESSION_ID)).toEqual({
      planMode: true,
      dispatchedRequestIds: ["request-1"],
    });
    expect(JSON.parse(await readFile(preferencePath(), "utf-8"))).toEqual({
      planMode: true,
      dispatchedRequestIds: ["request-1"],
    });
    expect(
      (await readdir(claudeSessionPreferencesDir())).some(
        (name) => name.endsWith(".tmp") || name.endsWith(".lock"),
      ),
    ).toBe(false);
  });

  test("waits for a lock held by another process before merging", async () => {
    await mkdir(claudeSessionPreferencesDir(), { recursive: true });
    const lockPath = `${preferencePath()}.lock`;
    await writeFile(lockPath, "other process", "utf-8");
    let settled = false;
    const update = updateSessionPreferences(SESSION_ID, { planMode: true }).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(settled).toBe(false);

    await rm(lockPath, { force: true });
    await update;
    expect(await readSessionPreferences(SESSION_ID)).toEqual({
      planMode: true,
    });
  });

  /** Write a lock as another process would, optionally back-dated past the stale window. */
  async function seedLock(owner: Record<string, unknown>, options: { stale: boolean }) {
    await mkdir(claudeSessionPreferencesDir(), { recursive: true });
    const lockPath = `${preferencePath()}.lock`;
    await writeFile(lockPath, JSON.stringify({ token: "seeded-owner", ...owner }), "utf-8");
    if (options.stale) {
      const staleDate = new Date(Date.now() - 60_000);
      await utimes(lockPath, staleDate, staleDate);
    }
    return lockPath;
  }

  /** The update is still waiting on the lock; release it and let the update land. */
  async function expectHeldUntilReleased(lockPath: string) {
    let settled = false;
    const update = updateSessionPreferences(SESSION_ID, { planMode: true }).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(settled).toBe(false);

    await rm(lockPath, { force: true });
    await update;
    expect(await readSessionPreferences(SESSION_ID)).toEqual({
      planMode: true,
    });
  }

  /** The update takes the lock over well inside the (shortened) wait. */
  async function expectTakenOver() {
    setPreferenceLockTimeoutForTesting(1_000);
    await updateSessionPreferences(SESSION_ID, { planMode: true });
    expect(await readSessionPreferences(SESSION_ID)).toEqual({
      planMode: true,
    });
    expect(
      (await readdir(claudeSessionPreferencesDir())).some(
        (name) => name.includes(".recover-") || name.endsWith(".lock"),
      ),
    ).toBe(false);
  }

  test("does not steal an old lock whose live owner still has its recorded identity", async () => {
    const owner = spawnLiveOwner();
    const lockPath = await seedLock(
      { pid: owner.pid, instance: "another-bridge", ...recordedIdentity(owner) },
      { stale: true },
    );
    await expectHeldUntilReleased(lockPath);
  });

  test("takes over at once a lock naming this process's pid under another instance", async () => {
    // A container restart can hand the dead bridge's pid to this one.
    await seedLock({ pid: process.pid, instance: "a-bridge-that-died" }, { stale: false });
    await expectTakenOver();
  });

  test("takes over at once a fresh lock whose owner pid is gone", async () => {
    await seedLock(
      { pid: await exitedChildPid(), instance: "a-bridge-that-died" },
      { stale: false },
    );
    await expectTakenOver();
  });

  test("keeps the stale window for a lock with no instance id, like unreadable metadata", async () => {
    const lockPath = await seedLock({ pid: await exitedChildPid() }, { stale: false });
    await expectHeldUntilReleased(lockPath);
  });

  test("never takes over a lock this process holds", async () => {
    const lockPath = await seedLock(
      { pid: process.pid, instance: BRIDGE_INSTANCE_ID },
      { stale: true },
    );
    await expectHeldUntilReleased(lockPath);
  });

  test.skipIf(!HAS_PROC)(
    "on Linux takes over at once a lock whose live pid has another start time",
    async () => {
      const owner = spawnLiveOwner();
      await seedLock(
        {
          pid: owner.pid,
          instance: "a-bridge-that-died",
          ...recordedIdentity(owner),
          procStart: "1",
        },
        { stale: false },
      );
      await expectTakenOver();
    },
  );

  test.skipIf(!HAS_PROC)("on Linux takes over at once a lock written before a reboot", async () => {
    const owner = spawnLiveOwner();
    await seedLock(
      {
        pid: owner.pid,
        instance: "a-bridge-that-died",
        ...recordedIdentity(owner),
        bootId: "another-boot",
      },
      { stale: false },
    );
    await expectTakenOver();
  });

  test.skipIf(!HAS_PS)(
    "without /proc evidence asks ps only once the lock is past the stale window",
    async () => {
      const owner = spawnLiveOwner();
      const reused = {
        pid: owner.pid,
        instance: "a-bridge-that-died",
        processStartedAt: owner.startedAt - 3_600_000,
      };
      // Fresh: a live owner's heartbeat would keep it so, and no ps is spawned.
      await expectHeldUntilReleased(await seedLock(reused, { stale: false }));
      await seedLock(reused, { stale: true });
      await expectTakenOver();
    },
  );

  test("a writer killed while taking the lock leaves nothing that blocks the next writer", async () => {
    // The bridge can die (SIGKILL, OOM) between creating its lock and naming
    // itself in it. An ownerless lock is recoverable only once stale (30 s), so
    // every prompt claim meanwhile waited out the lock timeout and answered
    // 503 (flakes 1305 and 1308). The child kills itself at that point.
    await mkdir(claudeSessionPreferencesDir(), { recursive: true });
    const here = import.meta.dir;
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
          const { setClaudeHomeForTesting } = await import(${JSON.stringify(join(here, "claude-home.ts"))});
          const preferences = await import(${JSON.stringify(join(here, "session-preferences.ts"))});
          setClaudeHomeForTesting(${JSON.stringify(testHome)});
          preferences.setBeforeOwnedFilePublishForTesting(() => process.kill(process.pid, "SIGKILL"));
          await preferences.updateSessionPreferences(${JSON.stringify(SESSION_ID)}, { planMode: false });
        `,
      ],
      { stdin: "ignore", stdout: "ignore", stderr: "pipe" },
    );
    expect(await child.exited).not.toBe(0);
    expect(child.signalCode).toBe("SIGKILL");

    setPreferenceLockTimeoutForTesting(1_000);
    await updateSessionPreferences(SESSION_ID, { planMode: true });
    expect(await readSessionPreferences(SESSION_ID)).toEqual({ planMode: true });
    expect(
      (await readdir(claudeSessionPreferencesDir())).some(
        (name) => name.endsWith(".lock") || name.includes(".recover-") || name.endsWith(".owner"),
      ),
    ).toBe(false);
    // A fresh Bun process that loads the preference modules: real start-up
    // work with nothing to await but its exit, so it gets more than Bun's 5 s.
  }, 30_000);

  test.each(["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM"])(
    "falls back without hard links (%s) for locks and recovery markers",
    async (code) => {
      await seedLock({ pid: process.pid, instance: "dead-bridge" }, { stale: false });
      const targets: string[] = [];
      const unsupported = spyOn(filesystem, "link").mockImplementation(async (_source, target) => {
        targets.push(String(target));
        throw Object.assign(new Error("unsupported"), { code });
      });
      try {
        await updateSessionPreferences(SESSION_ID, { planMode: true });
        expect(await readSessionPreferences(SESSION_ID)).toEqual({ planMode: true });
        expect(targets.some((name) => name.endsWith(".lock"))).toBe(true);
        expect(targets.some((name) => name.includes(".recover-"))).toBe(true);
        expect(await readdir(claudeSessionPreferencesDir())).toEqual([`${SESSION_ID}.json`]);
      } finally {
        unsupported.mockRestore();
      }
    },
  );

  test("publishes recovery markers with owner metadata already in the inode", async () => {
    await seedLock({ pid: process.pid, instance: "dead-bridge" }, { stale: false });
    const linked = filesystem.link;
    const targets: string[] = [];
    const publication = spyOn(filesystem, "link").mockImplementation(async (source, target) => {
      const owner = JSON.parse(await readFile(source, "utf8"));
      expect(owner.pid).toBe(process.pid);
      expect(owner.instance).toBe(BRIDGE_INSTANCE_ID);
      expect(owner.token).toBeString();
      await linked(source, target);
      expect(await readFile(target, "utf8")).toBe(await readFile(source, "utf8"));
      targets.push(String(target));
    });
    try {
      await updateSessionPreferences(SESSION_ID, { planMode: true });
      expect(targets.some((name) => name.includes(".recover-"))).toBe(true);
      expect(await readdir(claudeSessionPreferencesDir())).toEqual([`${SESSION_ID}.json`]);
    } finally {
      publication.mockRestore();
    }
  });

  test("reclaims stale incomplete staging files but retains fresh and live owners", async () => {
    await mkdir(claudeSessionPreferencesDir(), { recursive: true });
    const staging = () => `${preferencePath()}.lock.${crypto.randomUUID()}.owner`;
    const stale = staging();
    const fresh = staging();
    const live = staging();
    await writeFile(stale, "");
    await writeFile(fresh, "");
    const owner = spawnLiveOwner();
    await writeFile(
      live,
      JSON.stringify({
        token: "live",
        pid: owner.pid,
        instance: "live-bridge",
        ...recordedIdentity(owner),
      }),
    );
    const aged = new Date(Date.now() - 60_000);
    await Promise.all([utimes(stale, aged, aged), utimes(live, aged, aged)]);
    await updateSessionPreferences(SESSION_ID, { planMode: true });
    await expect(stat(stale)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await stat(fresh)).isFile()).toBe(true);
    expect((await stat(live)).isFile()).toBe(true);
  });

  test("refuses with a typed timeout when a live owner keeps the lock", async () => {
    const owner = spawnLiveOwner();
    const lockPath = await seedLock(
      { pid: owner.pid, instance: "another-bridge" },
      { stale: false },
    );
    setPreferenceLockTimeoutForTesting(50);

    await expect(updateSessionPreferences(SESSION_ID, { planMode: true })).rejects.toMatchObject({
      name: "PreferenceLockTimeoutError",
      code: "preference-lock-timeout",
    });
    expect(await readSessionPreferences(SESSION_ID)).toBeUndefined();
    expect(JSON.parse(await readFile(lockPath, "utf-8"))).toMatchObject({ pid: owner.pid });
  });

  test("recovers a recovery marker left by this process's pid under another instance", async () => {
    await mkdir(claudeSessionPreferencesDir(), { recursive: true });
    const lockPath = `${preferencePath()}.lock`;
    await writeFile(
      lockPath,
      JSON.stringify({ token: "dead-owner", pid: process.pid, instance: "a-bridge-that-died" }),
      "utf-8",
    );
    const lockStat = await stat(lockPath);
    await writeFile(
      `${lockPath}.recover-${lockStat.dev}-${lockStat.ino}`,
      JSON.stringify({ token: "dead-recovery", pid: process.pid, instance: "a-bridge-that-died" }),
      "utf-8",
    );

    await expectTakenOver();
  });

  test("recovers an abandoned stale-recovery marker and cleans it up", async () => {
    await mkdir(claudeSessionPreferencesDir(), { recursive: true });
    const lockPath = `${preferencePath()}.lock`;
    await writeFile(lockPath, JSON.stringify({ token: "dead-owner", pid: 999_999_999 }), "utf-8");
    const lockStat = await stat(lockPath);
    const recoveryPath = `${lockPath}.recover-${lockStat.dev}-${lockStat.ino}`;
    await writeFile(
      recoveryPath,
      JSON.stringify({ token: "dead-recovery", pid: 999_999_999 }),
      "utf-8",
    );
    const staleDate = new Date(Date.now() - 60_000);
    await Promise.all([
      utimes(lockPath, staleDate, staleDate),
      utimes(recoveryPath, staleDate, staleDate),
    ]);

    await updateSessionPreferences(SESSION_ID, { planMode: true });

    expect(await readSessionPreferences(SESSION_ID)).toEqual({
      planMode: true,
    });
    expect(
      (await readdir(claudeSessionPreferencesDir())).some(
        (name) => name.includes(".recover-") || name.endsWith(".lock"),
      ),
    ).toBe(false);
  });

  test("removes temporary files when the atomic rename fails", async () => {
    await mkdir(preferencePath(), { recursive: true });

    await expect(updateSessionPreferences(SESSION_ID, { planMode: true })).rejects.toBeTruthy();

    const entries = await readdir(claudeSessionPreferencesDir());
    expect(entries.some((name) => name.endsWith(".tmp"))).toBe(false);
    expect(entries.some((name) => name.endsWith(".lock"))).toBe(false);
  });

  test("does not serialize independent session writes through one queue", async () => {
    await Promise.all([
      updateSessionPreferences(SESSION_ID, { planMode: true }),
      updateSessionPreferences(OTHER_SESSION_ID, { planMode: false }),
    ]);

    expect(await readSessionPreferences(SESSION_ID)).toEqual({
      planMode: true,
    });
    expect(await readSessionPreferences(OTHER_SESSION_ID)).toEqual({
      planMode: false,
    });
  });

  test("recovers after a failed write instead of wedging the session queue", async () => {
    await writeFile(join(testHome, ".claude"), "not a directory", "utf-8");

    await expect(updateSessionPreferences(SESSION_ID, { planMode: true })).rejects.toBeTruthy();

    await rm(join(testHome, ".claude"));
    await updateSessionPreferences(SESSION_ID, { planMode: false });
    expect(await readSessionPreferences(SESSION_ID)).toEqual({
      planMode: false,
    });
  });

  test("serializes deletion after writes and allows idempotent retries", async () => {
    const write = updateSessionPreferences(SESSION_ID, {
      planMode: true,
      dispatchedRequestIds: ["request-1"],
    });
    const deletion = deleteSessionPreferences(SESSION_ID.toUpperCase());
    await Promise.all([write, deletion]);

    expect(await readSessionPreferences(SESSION_ID)).toBeUndefined();
    await expect(deleteSessionPreferences(SESSION_ID)).resolves.toBeUndefined();
  });

  test("recovers after a failed deletion instead of wedging the session queue", async () => {
    await mkdir(preferencePath(), { recursive: true });

    await expect(deleteSessionPreferences(SESSION_ID)).rejects.toBeTruthy();

    await rm(preferencePath(), { recursive: true, force: true });
    await updateSessionPreferences(SESSION_ID, { planMode: true });
    await deleteSessionPreferences(SESSION_ID);
    expect(await readSessionPreferences(SESSION_ID)).toBeUndefined();
  });
});
