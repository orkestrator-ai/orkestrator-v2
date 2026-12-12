import { afterEach, describe, expect, test } from "bun:test";
import { ChangeEvidenceRecorder } from "@orkestrator/protocol/node/change-tracking/evidence-builders";
import { ChangeEvidenceSpool } from "@orkestrator/protocol/node/change-tracking/evidence-spool";
import type { ChangeEvidencePosition } from "@orkestrator/protocol/session-activity-batch";
import { createHarness, spoolSource, type Harness } from "./service-test-support.js";

/**
 * 2033: the activity answer carries the bridge's evidence spool position, and
 * the backend reads `/change-evidence` only when that position moved.
 */

const harnesses: Harness[] = [];
afterEach(() => {
  for (const harness of harnesses.splice(0)) harness.cleanup();
});

function recorderFor(spool: ChangeEvidenceSpool): ChangeEvidenceRecorder {
  return new ChangeEvidenceRecorder({
    spool,
    provider: "claude",
    capabilities: {
      resolution: "resolved",
      beforeTurn: "controlled-dispatch",
      afterTurn: "terminal-observed",
      beforeTool: "awaited",
      afterTool: "awaited",
      historicalCallIdentity: "stable",
      fileEvidence: { resolution: "confirmed", kinds: ["replacement"] },
      turnDiff: "absent",
      captureExecutor: "host-worker",
      captureAvailability: "ready",
      backgroundCompletion: "launch-only",
    },
  });
}

/**
 * One bridge process: a spool, a recorder writing to it, and an evidence
 * source that counts every request the backend makes to it. `sweep()` stands
 * for one activity sweep: one activity request (whose answer carries the
 * spool position when `reportsPosition`), then the change-tracking hook.
 */
function bridge(h: Harness, options: { reportsPosition: boolean; refuseAcks?: () => boolean }) {
  let spool = new ChangeEvidenceSpool();
  let recorder = recorderFor(spool);
  const requests = { activity: 0, read: 0, ack: 0 };
  const source = {
    ...spoolSource(spool),
    read: async (cursor: number, epoch: string | null) => {
      requests.read += 1;
      return spool.read(epoch && epoch !== spool.runtimeEpoch ? 0 : cursor);
    },
    body: async (id: string) => spool.readBody(id),
    ack: async (request: Parameters<ChangeEvidenceSpool["acknowledge"]>[0]) => {
      requests.ack += 1;
      if (options.refuseAcks?.()) throw new Error("bridge unavailable");
      spool.acknowledge(request);
    },
  };
  const activity = (): ChangeEvidencePosition | undefined => {
    requests.activity += 1;
    return options.reportsPosition ? spool.position() : undefined;
  };
  return {
    requests,
    get spool() {
      return spool;
    },
    write(callId: string) {
      recorder.tool(
        { conversationId: "s1", callId },
        {
          toolKind: "file-write",
          phase: "succeeded",
          executionOccurrence: "started",
          evidence: [
            {
              kind: "replacement",
              path: callId,
              before: null,
              after: "new\n",
              extent: "whole-file",
              origin: "result",
              claim: "provider-reported",
            },
          ],
        },
      );
    },
    /** A restarted bridge process: a fresh spool under a new epoch. */
    restart() {
      spool = new ChangeEvidenceSpool();
      recorder = recorderFor(spool);
    },
    sweep: () => h.service.pullEvidence(source, activity()),
  };
}

function setup(options: { reportsPosition: boolean; refuseAcks?: () => boolean }) {
  const h = createHarness();
  harnesses.push(h);
  return { h, bridge: bridge(h, options) };
}

function bridgeRequests(requests: { activity: number; read: number; ack: number }): number {
  return requests.activity + requests.read + requests.ack;
}

describe("change evidence pulled only when its position moved (2033)", () => {
  test("an idle session causes no evidence request once the position is held", async () => {
    const { bridge: b } = setup({ reportsPosition: true });
    // A new epoch: the first sweep reads and adopts the cursor; the second
    // acknowledges it. Neither can be skipped.
    await b.sweep();
    await b.sweep();
    expect(b.requests).toEqual({ activity: 2, read: 2, ack: 1 });
    for (let pass = 0; pass < 10; pass++) await b.sweep();
    expect(b.requests).toEqual({ activity: 12, read: 2, ack: 1 });
  });

  test("bridge requests per idle sweep halve, by count", async () => {
    const measure = async (reportsPosition: boolean) => {
      const { bridge: b } = setup({ reportsPosition });
      await b.sweep();
      await b.sweep();
      const before = bridgeRequests(b.requests);
      for (let pass = 0; pass < 20; pass++) await b.sweep();
      return (bridgeRequests(b.requests) - before) / 20;
    };
    // Before: an activity request and an empty `/change-evidence` page.
    expect(await measure(false)).toBe(2);
    // After: the activity request alone.
    expect(await measure(true)).toBe(1);
  });

  test("new evidence is pulled on the next sweep", async () => {
    const { h, bridge: b } = setup({ reportsPosition: true });
    await b.sweep();
    await b.sweep();
    const settled = { ...b.requests };
    b.write("w1");
    expect(await b.sweep()).toBeGreaterThan(0);
    expect(b.requests.read).toBe(settled.read + 1);
    expect(b.spool.stats()).toMatchObject({ entries: 0, bodies: 0 });
    expect(h.service.ledger.cursor(spoolSource(b.spool).sourceKey)).toMatchObject({
      runtimeEpoch: b.spool.runtimeEpoch,
      cursor: b.spool.position().cursor,
    });
    // The acknowledgment that followed the ingest covers the idle sweeps after it.
    const afterIngest = { ...b.requests };
    for (let pass = 0; pass < 3; pass++) await b.sweep();
    expect(b.requests.read).toBe(afterIngest.read);
    expect(b.requests.ack).toBe(afterIngest.ack);
  });

  test("a bridge restart (new epoch) causes a pull", async () => {
    const { bridge: b } = setup({ reportsPosition: true });
    await b.sweep();
    await b.sweep();
    const settled = { ...b.requests };
    b.restart();
    await b.sweep();
    expect(b.requests.read).toBe(settled.read + 1);
    // The adopted cursor is acknowledged once, then the new epoch is held too.
    await b.sweep();
    const adopted = { ...b.requests };
    await b.sweep();
    await b.sweep();
    expect(b.requests.read).toBe(adopted.read);
  });

  test("an older bridge whose answer lacks the position is read every sweep", async () => {
    const { bridge: b } = setup({ reportsPosition: false });
    for (let pass = 0; pass < 5; pass++) await b.sweep();
    expect(b.requests.read).toBe(5);
  });

  test("an unsettled acknowledgment is retried even when the position matches", async () => {
    let refuse = false;
    const { bridge: b } = setup({ reportsPosition: true, refuseAcks: () => refuse });
    await b.sweep();
    await b.sweep();
    b.write("w1");
    refuse = true;
    await b.sweep();
    expect(b.spool.stats().entries).toBeGreaterThan(0);
    refuse = false;
    // The cursor already equals the position; the pending acknowledgment
    // still forces a pull, which releases the spool.
    await b.sweep();
    expect(b.spool.stats()).toMatchObject({ entries: 0, bodies: 0 });
    const settled = { ...b.requests };
    await b.sweep();
    expect(b.requests).toEqual({ ...settled, activity: settled.activity + 1 });
  });

  test("a position with dropped entries waiting as a gap is always pulled", async () => {
    const { h, bridge: b } = setup({ reportsPosition: true });
    await b.sweep();
    await b.sweep();
    const source = spoolSource(b.spool);
    const reads = b.requests.read;
    const position = { ...b.spool.position(), gap: true as const };
    // The counting source is the bridge's; this one reads the same spool.
    await h.service.pullEvidence(
      {
        ...source,
        read: (cursor, epoch) => {
          b.requests.read += 1;
          return source.read(cursor, epoch);
        },
      },
      position,
    );
    expect(b.requests.read).toBe(reads + 1);
  });
});
