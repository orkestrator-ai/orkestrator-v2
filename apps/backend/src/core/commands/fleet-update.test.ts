import { afterEach, expect, test } from "bun:test";
import type { FleetSnapshot } from "@orkestrator/protocol/contract/domains/system";
import {
  hostMaintenanceSnapshotFixture,
  hostUpdateJobFixture,
} from "@orkestrator/protocol/testing/host-maintenance-fixtures";
import type {
  HostMaintenanceSnapshot,
  HostUpdateJob,
} from "@orkestrator/protocol/host-maintenance";
import { createPublicApiHarness, type PublicApiHarness } from "../public-api/test-support.js";
import { FleetUpdateCoordinator } from "./fleet-update.js";
import type { CommandContext } from "./context.js";

const fixtures = new Set<PublicApiHarness>();
afterEach(async () => {
  for (const h of fixtures) await h.context.fleetUpdate?.stop();
  for (const h of fixtures) await h.cleanup();
  fixtures.clear();
});
async function fixture() {
  const h = await createPublicApiHarness();
  fixtures.add(h);
  return h;
}
async function eventually(check: () => Promise<boolean>) {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await Bun.sleep(10);
  }
  throw new Error("Batch did not reach the expected stage");
}

// No updater, executor or network. Exercise the actual public host action and
// receipt recovery against an in-memory job and isolated SQLite storage.
function simulated(h: PublicApiHarness, events: string[], name: string, current = false) {
  const status = hostMaintenanceSnapshotFixture();
  const jobs: HostUpdateJob[] = [];
  h.context.hostMaintenance = {
    snapshot: () => status,
    requestCheck: () => {
      events.push(name + " check");
      status.revision++;
      status.updater = {
        ...status.updater,
        checkedAt: new Date().toISOString(),
        updateAvailable: !current,
        latestVersion: "2.22.0",
      };
      return status;
    },
    requestUpdate: (input: Partial<HostUpdateJob>) => {
      events.push(name + " apply");
      status.job = hostUpdateJobFixture(input);
      jobs.push(status.job);
      return status.job;
    },
    assertOutcomeCapacity() {},
    retainOutcome() {},
    releaseOutcome() {},
    job: (id: string) => jobs.find((job) => job.id === id),
  } as unknown as CommandContext["hostMaintenance"];
  return { status, jobs };
}

type Remote = (name: string, args: Record<string, unknown>) => unknown;
async function setup(
  h: PublicApiHarness,
  remotes: Record<string, Remote>,
  now = Date.now,
  callMs?: number,
) {
  h.context.nodes = {
    isLeaf: () => false,
    link: (id: string) =>
      remotes[id]
        ? {
            connected: true,
            hello: { installationId: id },
            invokeCommand: ({ name }: { name: string }, args: Record<string, unknown>) =>
              remotes[id]!(name, args),
          }
        : null,
  } as unknown as CommandContext["nodes"];
  const coordinator = new FleetUpdateCoordinator(
    h.context,
    (args) => h.commands.get("public_action")!(args, h.context),
    now,
    callMs,
  );
  h.context.fleetUpdate = coordinator;
  const read = async (requestId?: string) =>
    (await h.commands.get("get_fleet_update")!(requestId ? { requestId } : {}, {
      ...h.context,
    })) as FleetSnapshot;
  const { installationId, namespace } = await read();
  const submit = (nodeIds: string[], requestId = "first", maxWaitSeconds = 1800) =>
    h.commands.get("start_fleet_update")!(
      { installationId, namespace, requestId, nodeIds, drain: "when-idle", maxWaitSeconds },
      h.context,
    );
  return { read, submit, coordinator, installationId };
}

test("concurrent clients, lost host reply, no windows, restart and exact job recovery", async () => {
  const h = await fixture();
  const leaf = await fixture();
  const events: string[] = [];
  const remote = simulated(leaf, events, "leaf");
  const leafId = (await leaf.storage.previewServices.getPreviewBackendIdentity()).instanceId;
  simulated(h, events, "self", true);
  let disconnected = true;
  const remotes: Record<string, Remote> = {
    [leafId]: async (name, args) => {
      if (args.action === "run.get" && disconnected) throw new Error("offline");
      const result = await leaf.commands.get(name)!(args, leaf.context);
      if (args.action === "host.update.apply") throw new Error("reply lost");
      return result;
    },
  };
  const owner = await setup(h, remotes);
  const ids = [owner.installationId, leafId];
  const [first, second] = await Promise.all([owner.submit(ids), owner.submit(ids)]);
  expect(first).toBe(second);
  await expect(Promise.resolve(owner.submit(ids, "conflict"))).rejects.toThrow("in progress");
  await expect(Promise.resolve(owner.submit(ids, "first", 600))).rejects.toThrow(
    "different request",
  );
  // No observer or environment remains mounted while the requests run.
  await eventually(async () => events.includes("self check"));
  expect(events).toEqual(["leaf check", "leaf apply", "self check"]);
  expect(remote.jobs).toMatchObject([
    { drain: "when-idle", requestedVersion: "2.22.0", maxWaitSeconds: 1800 },
  ]);
  const before = await owner.read();
  expect(before.operation).toMatchObject({
    operationId: first,
    actions: ["refresh"],
    targets: [
      { nodeId: leafId, state: "submitting" },
      { nodeId: owner.installationId, state: "current" },
    ],
  });
  await owner.coordinator.stop();
  const next = await h.restart();
  fixtures.delete(h);
  fixtures.add(next);
  disconnected = false;
  const resumed = await setup(next, remotes);
  resumed.coordinator.wake();
  await eventually(async () => (await resumed.read()).operation?.targets[0]?.state === "accepted");
  expect(await resumed.submit(ids)).toBe(first);
  remote.jobs[0]!.state = "succeeded";
  resumed.coordinator.wake();
  await eventually(async () => (await resumed.read()).operation?.state === "succeeded");
  const latest = await resumed.read();
  expect(latest).toEqual(await resumed.read("first"));
  expect(latest.operation?.revision).toBeGreaterThan(before.operation!.revision);
  expect(latest.operation?.actions).toEqual(["review"]);
  expect(remote.jobs).toHaveLength(1);
  // A client can tell this batch's own job, and when it settled, from later host activity.
  expect(latest.operation?.targets[0]).toMatchObject({ jobId: remote.jobs[0]!.id });
  expect(Date.parse(latest.operation!.targets[0]!.settledAt!)).toBeGreaterThan(0);
});

test("mixed outcomes, deadline, check race, offline and unsupported hosts do not prevent self last", async () => {
  const h = await fixture();
  const events: string[] = [];
  simulated(h, events, "self", true);
  let time = 10;
  const base = hostMaintenanceSnapshotFixture();
  const snapshot = (overrides: Partial<HostMaintenanceSnapshot>) => ({ ...base, ...overrides });
  const owner = await setup(
    h,
    {
      busy: () => snapshot({ job: hostUpdateJobFixture() }),
      old: () => snapshot({ updater: { ...base.updater, available: false } }),
      broken: () => snapshot({ updater: { ...base.updater, checkError: "private text" } }),
      slow: () => snapshot({ checkRequest: { id: "a", requestedAt: "t" } }),
      race: (name) =>
        name === "request_host_update_check" ? snapshot({ job: hostUpdateJobFixture() }) : base,
    },
    () => time,
  );
  await owner.submit([owner.installationId, "busy", "old", "offline", "broken", "slow", "race"]);
  await eventually(async () => (await owner.read()).operation?.targets[5]?.state === "busy");
  expect(events).toEqual([]);
  time += 90001;
  owner.coordinator.wake();
  await eventually(async () => (await owner.read()).operation?.state === "partial");
  const result = await owner.read();
  expect(result.operation?.targets.map((t) => t.state)).toEqual([
    "busy",
    "unsupported",
    "offline",
    "failed",
    "timeout",
    "busy",
    "current",
  ]);
  expect(JSON.stringify(result)).not.toContain("private text");
  expect(events).toEqual(["self check"]);
});

test("local acceptance is not completion and a later failure is visible to another client", async () => {
  const h = await fixture();
  const local = simulated(h, [], "self");
  const owner = await setup(h, {});
  await owner.submit([owner.installationId]);
  await eventually(async () => (await owner.read()).operation?.targets[0]?.state === "accepted");
  local.jobs[0]!.state = "failed";
  owner.coordinator.wake();
  await eventually(async () => (await owner.read()).operation?.state === "failed");
  expect((await owner.read("first")).operation?.targets[0]?.state).toBe("failed");
  expect(local.jobs).toHaveLength(1);
});

test("invalid or provisional targets and invalid wait limits are rejected before admission", async () => {
  const h = await fixture();
  const owner = await setup(h, {});
  for (const ids of [[], ["same", "same"], ["provisional:leaf"], ["bad id"]]) {
    await expect(Promise.resolve(owner.submit(ids))).rejects.toThrow("Invalid");
  }
  await expect(Promise.resolve(owner.submit(["a"], "first", 1))).rejects.toThrow("Invalid");
  expect((await owner.read()).operation).toBeNull();
});

test("uncertain submission without a matching receipt expires unconfirmed, never resubmits", async () => {
  const h = await fixture();
  const actions: unknown[] = [];
  let now = 0;
  const snapshot = hostMaintenanceSnapshotFixture();
  const owner = await setup(
    h,
    {
      leaf: (name, args) => {
        if (name === "get_host_maintenance") return snapshot;
        if (name === "request_host_update_check")
          return {
            ...snapshot,
            updater: {
              ...snapshot.updater,
              updateAvailable: true,
              latestVersion: "2.22.0",
              checkedAt: new Date().toISOString(),
            },
          };
        actions.push(args.action);
        throw new Error("disconnected");
      },
    },
    () => now,
  );
  await owner.submit(["leaf"]);
  await eventually(async () => actions.includes("host.update.apply"));
  now = 90001;
  owner.coordinator.wake();
  await eventually(async () => (await owner.read()).operation?.stage === "unconfirmed");
  expect((await owner.read()).operation?.targets[0]?.state).toBe("unknown");
  expect(actions.filter((action) => action === "host.update.apply")).toHaveLength(1);
  expect(actions).toContain("run.get");
});

test("a lost check reply resumes from the host snapshot without a second check", async () => {
  const h = await fixture();
  const snapshot = hostMaintenanceSnapshotFixture();
  let checks = 0;
  const owner = await setup(h, {
    leaf: (name) => {
      if (name === "get_host_maintenance") return snapshot;
      checks++;
      snapshot.updater = {
        ...snapshot.updater,
        checkedAt: new Date().toISOString(),
        updateAvailable: false,
      };
      throw new Error("lost check reply");
    },
  });
  await owner.submit(["leaf"]);
  await eventually(async () => checks === 1);
  owner.coordinator.wake();
  await eventually(async () => (await owner.read()).operation?.state === "succeeded");
  expect(checks).toBe(1);
});

function hangingCheck(snapshot: HostMaintenanceSnapshot, counter: { checks: number }): Remote {
  return (name) => {
    if (name === "get_host_maintenance") return snapshot;
    counter.checks++;
    // The leaf runs the check, but its reply never arrives.
    snapshot.updater = {
      ...snapshot.updater,
      checkedAt: new Date(Date.now() + 1000).toISOString(),
      updateAvailable: false,
    };
    snapshot.revision++;
    return new Promise(() => {});
  };
}

test("a hanging check reply keeps reading the snapshot until the check deadline", async () => {
  const h = await fixture();
  const counter = { checks: 0 };
  const owner = await setup(
    h,
    { leaf: hangingCheck(hostMaintenanceSnapshotFixture(), counter) },
    Date.now,
    20,
  );
  await owner.submit(["leaf"]);
  await eventually(async () => (await owner.read()).operation?.state === "succeeded");
  expect((await owner.read()).operation?.targets[0]?.state).toBe("current");
  expect(counter.checks).toBe(1);
});

test("a restart while checking recovers from the snapshot without a second check", async () => {
  const h = await fixture();
  const counter = { checks: 0 };
  const snapshot = hostMaintenanceSnapshotFixture();
  const remotes = { leaf: hangingCheck(snapshot, counter) };
  // The check reply is still outstanding when the backend stops.
  const owner = await setup(h, { leaf: (name, args) => remotes.leaf(name, args) });
  await owner.submit(["leaf"]);
  await eventually(async () => counter.checks === 1);
  expect((await owner.read()).operation?.targets[0]?.state).toBe("checking");
  await owner.coordinator.stop();
  const next = await h.restart();
  fixtures.delete(h);
  fixtures.add(next);
  const resumed = await setup(next, remotes);
  resumed.coordinator.wake();
  await eventually(async () => (await resumed.read()).operation?.state === "succeeded");
  expect((await resumed.read()).operation?.targets[0]?.state).toBe("current");
  expect(counter.checks).toBe(1);
});

test("a host failure after its job exists stays observed and expires unconfirmed", async () => {
  const h = await fixture();
  const local = simulated(h, [], "self");
  // The job is created, then the host cannot keep its outcome: the receipt
  // fails without naming the job.
  (h.context.hostMaintenance as unknown as { retainOutcome: () => void }).retainOutcome = () => {
    throw new Error("disk full");
  };
  let now = 0;
  const owner = await setup(h, {}, () => now);
  await owner.submit([owner.installationId]);
  await eventually(async () => local.jobs.length === 1);
  owner.coordinator.wake();
  await Bun.sleep(50);
  expect((await owner.read()).operation?.targets[0]?.state).toBe("submitting");
  now = 90_001;
  owner.coordinator.wake();
  await eventually(async () => (await owner.read()).operation?.stage === "unconfirmed");
  expect((await owner.read()).operation?.targets[0]?.state).toBe("unknown");
  expect(local.jobs).toHaveLength(1);
});

test("an incompatible apply action version settles unsupported, not failed", async () => {
  const h = await fixture();
  const leaf = await fixture();
  const remote = simulated(leaf, [], "leaf");
  const leafId = (await leaf.storage.previewServices.getPreviewBackendIdentity()).instanceId;
  const owner = await setup(h, {
    [leafId]: (name, args) =>
      leaf.commands.get(name)!(
        args.action === "host.update.apply" ? { ...args, actionVersion: 999 } : args,
        leaf.context,
      ),
  });
  await owner.submit([leafId]);
  await eventually(async () => (await owner.read()).operation?.state === "failed");
  expect((await owner.read()).operation?.targets[0]?.state).toBe("unsupported");
  expect(remote.jobs).toHaveLength(0);
});

test("an interrupted host receipt settles unconfirmed at once without resubmitting", async () => {
  const h = await fixture();
  const leaf = await fixture();
  const events: string[] = [];
  simulated(leaf, events, "leaf");
  const leafId = (await leaf.storage.previewServices.getPreviewBackendIdentity()).instanceId;
  const owner = await setup(
    h,
    {
      [leafId]: async (name, args) => {
        const result = (await leaf.commands.get(name)!(args, leaf.context)) as {
          receipt?: { state: string };
        };
        if (args.action === "host.update.apply") throw new Error("reply lost");
        if (args.action === "run.get" && result.receipt) result.receipt.state = "interrupted";
        return result;
      },
    },
    () => 0,
  );
  await owner.submit([leafId]);
  await eventually(async () => (await owner.read()).operation?.stage === "unconfirmed");
  expect((await owner.read()).operation?.targets[0]?.state).toBe("unknown");
  expect(events.filter((event) => event === "leaf apply")).toHaveLength(1);
});

test("a connecting link and a local updater that is not ready wait until the deadline", async () => {
  const h = await fixture();
  const local = simulated(h, [], "self");
  local.status.updater = { ...local.status.updater, kind: "standalone", available: false };
  let now = 0;
  const owner = await setup(h, {}, () => now);
  h.context.nodes = {
    isLeaf: () => false,
    link: () => ({ connected: false, view: { state: "connecting" } }),
  } as unknown as CommandContext["nodes"];
  await owner.submit(["connecting", owner.installationId]);
  for (let i = 0; i < 3; i++) {
    owner.coordinator.wake();
    await Bun.sleep(20);
  }
  expect((await owner.read()).operation?.targets.map((t) => t.state)).toEqual([
    "checking",
    "queued",
  ]);
  now = 90_001;
  owner.coordinator.wake();
  // The leaf's deadline passes; only then does the command node start its own check.
  await eventually(async () => (await owner.read()).operation?.targets[1]?.state === "checking");
  expect((await owner.read()).operation?.targets[0]?.state).toBe("timeout");
  for (let i = 0; i < 3; i++) {
    owner.coordinator.wake();
    await Bun.sleep(20);
  }
  expect((await owner.read()).operation?.targets[1]?.state).toBe("checking");
  now = 180_002;
  owner.coordinator.wake();
  await eventually(async () => (await owner.read()).operation?.state === "failed");
  expect((await owner.read()).operation?.targets.map((t) => t.state)).toEqual([
    "timeout",
    "timeout",
  ]);
  expect(local.jobs).toHaveLength(0);
});
