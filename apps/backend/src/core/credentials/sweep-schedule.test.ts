import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { installControlledTimeout } from "../../../../../tests/helpers/controlled-timeout.js";
import { StorageService } from "../storage/service.js";
import { storageDatabase } from "../storage/test-support.js";
import { CREDENTIAL_REQUESTS_STORE } from "./layout.js";
import {
  createCredentialHarness,
  TEST_SECRET,
  type CredentialHarness,
} from "./service-test-support.js";

const INTERVAL_MS = 60_000;
const harnesses: CredentialHarness[] = [];
afterEach(async () => {
  for (const each of harnesses.splice(0)) await each.close();
});

async function harness() {
  const created = await createCredentialHarness({ sweepIntervalMs: INTERVAL_MS });
  harnesses.push(created);
  return created;
}

/** Lets the reschedule a commit queues as a microtask run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

async function requestToken(h: CredentialHarness) {
  return h.service.requestAccess(h.caller, {
    label: "Token",
    purpose: "deploy",
    use: "command",
    bindingName: "TOKEN",
  });
}

async function until(condition: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe("credential sweep timer (efficiency L-10)", () => {
  test("creates no timer when nothing is outstanding", async () => {
    const h = await harness();
    await settle();
    expect(h.service.nextSweepAt).toBeNull();
  });

  test("arms for a pending request's expiry, then for the grant's", async () => {
    const h = await harness();
    const request = await requestToken(h);
    await settle();
    expect(h.service.nextSweepAt).toBe(request.expiresAt);

    await h.service.approve({
      requestId: request.id,
      revision: request.revision,
      source: { kind: "value", value: TEST_SECRET },
    });
    await settle();
    const grant = h.service.tabSnapshot({ environmentId: "env-1" }).grants[0]!;
    expect(grant.state).toBe("active");
    // The grant ends no later than its wall-clock expiry; the request is no
    // longer pending, so it no longer holds the timer earlier.
    expect(h.service.nextSweepAt).not.toBeNull();
    expect(h.service.nextSweepAt!).toBeLessThanOrEqual(grant.expiresAt);
    expect(h.service.nextSweepAt!).toBeGreaterThan(h.clock.now);

    await h.service.revokeGrant(grant.id);
    await settle();
    expect(h.service.nextSweepAt).toBeNull();
  });

  test("fires at the earliest expiry and disarms once nothing is left", async () => {
    const h = await harness();
    const request = await requestToken(h);
    h.service.stop();
    // A backend that starts 5 ms before the request expires: its timer is due
    // then, not one polling interval later.
    h.clock.now = request.expiresAt - 5;
    const restarted = h.restart({ sweepIntervalMs: INTERVAL_MS });
    restarted.start();
    expect(restarted.nextSweepAt).toBe(request.expiresAt);
    h.clock.now = request.expiresAt;
    await until(
      () =>
        restarted.tabSnapshot({ environmentId: "env-1" }).requests[0]?.state === "expired" &&
        restarted.nextSweepAt === null,
      "the armed sweep to expire the request and disarm",
    );
  });

  test("backs off a failed expiry write while deadline reads still work", async () => {
    const h = await harness();
    const timer = installControlledTimeout(INTERVAL_MS);
    try {
      const request = await requestToken(h);
      const records = h.storage.credentialRecordStore();
      const db = storageDatabase(h.storage).db;
      db.exec(`CREATE TEMP TRIGGER fixture_fail_expiry BEFORE UPDATE ON store_rows
        WHEN NEW.store = '${CREDENTIAL_REQUESTS_STORE}'
        BEGIN SELECT RAISE(ABORT, 'fixture expiry transaction failed'); END`);
      h.clock.now = request.expiresAt;

      h.service.sweep();
      await settle();
      expect(records.getRequest(request.id)?.state).toBe("pending");
      expect(h.service.nextSweepAt).toBe(h.clock.now + INTERVAL_MS);

      db.exec("DROP TRIGGER fixture_fail_expiry");
      h.advance(INTERVAL_MS);
      expect(timer.advance()).toBe(1);
      await settle();
      expect(records.getRequest(request.id)?.state).toBe("expired");
      expect(h.service.nextSweepAt).toBeNull();
    } finally {
      h.service.stop();
      timer.restore();
    }
  });

  test("the idle registry writer recovers a peer's abandoned reservation and files", async () => {
    const h = await harness();
    const timer = installControlledTimeout(INTERVAL_MS);
    const peer = new StorageService(h.dataDir);
    await peer.init();
    const records = h.storage.credentialRecordStore();
    const writer = h.service;
    const sweep = spyOn(writer, "sweep");
    let peerClosed = false;
    try {
      await writer.reconcileStartup();
      h.advance(INTERVAL_MS);
      expect(timer.advance()).toBe(1);
      expect(sweep).not.toHaveBeenCalled();

      const peerService = h.restart({ records: peer.credentialRecordStore(), sweepIntervalMs: 0 });
      const request = await peerService.requestAccess(h.caller, {
        label: "Token",
        purpose: "fixture",
        use: "command",
        bindingName: "TOKEN",
      });
      const { grant } = await peerService.approve({
        requestId: request.id,
        revision: request.revision,
        source: { kind: "value", value: TEST_SECRET },
      });
      const peerRecords = peer.credentialRecordStore();
      const storedGrant = peerRecords.getGrant(grant.id)!;
      const id = crypto.randomUUID();
      const directory = path.join(h.dataDir, "credentials", "runs", id);
      await mkdir(directory, { recursive: true });
      const file = path.join(directory, "TOKEN");
      await writeFile(file, TEST_SECRET);
      const owner = { pid: fakePid(22), start: "exited-fixture" };
      peerRecords.transaction((tx) => {
        tx.putGrant({ ...storedGrant, uses: 1, internal: { ...storedGrant.internal, owner } });
        tx.putOperation({
          id,
          environmentId: grant.environmentId,
          tabId: grant.tabId,
          grantId: grant.id,
          kind: "command",
          state: "reserved",
          createdAt: h.clock.now,
          cleanup: "none",
          summary: "fixture",
          internal: {
            idempotencyKey: null,
            fingerprint: "fixture",
            bootId: storedGrant.internal.bootId,
            owner,
          },
        });
        tx.putRunCleanup({ id, environmentId: grant.environmentId, owner });
      });
      peerService.stop();
      peer.close();
      peerClosed = true;

      h.advance(INTERVAL_MS);
      expect(timer.advance()).toBe(1);
      expect(sweep).toHaveBeenCalledTimes(1);
      await until(() => records.getOperation(id)?.cleanup === "confirmed", "peer file cleanup");
      expect(records.getOperation(id)?.state).toBe("cancelled_before_start");
      expect(records.getGrant(grant.id)?.uses).toBe(0);
      expect(records.listRunCleanup()).toEqual([]);
      await expect(access(file)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      sweep.mockRestore();
      writer.stop();
      timer.restore();
      if (!peerClosed) peer.close();
    }
  });

  test("stop clears an armed timer and later writes do not re-arm it", async () => {
    const h = await harness();
    await requestToken(h);
    await settle();
    expect(h.service.nextSweepAt).not.toBeNull();
    h.service.stop();
    expect(h.service.nextSweepAt).toBeNull();
    // A committed write to the shared records after the stop, by another service.
    await h.restart().requestAccess(h.caller, {
      label: "Second",
      purpose: "deploy",
      use: "command",
      bindingName: "SECOND",
    });
    await settle();
    expect(h.service.nextSweepAt).toBeNull();
  });
});
