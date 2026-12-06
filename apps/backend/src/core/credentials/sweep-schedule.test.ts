/**
 * Efficiency L-10 (report 2026-12-05): the credential sweep used to run every
 * 5 s with nothing outstanding. It is now armed for the earliest expiry, polls
 * only while work with no due time is outstanding, and `stop()` clears it.
 */
import { afterEach, describe, expect, test } from "bun:test";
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
