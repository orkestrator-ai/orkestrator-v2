/**
 * Ticket admission against restarts, recovery sweeps and machines that go
 * away: a reservation being fenced or sent is never settled under it, every
 * restartable copy is fenced, and a refused or abandoned reservation can be
 * recovered (docs/architecture/backend-operations.md, "Ticket build admission").
 */
import { afterEach, expect, test } from "bun:test";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { admitTicket, reconcileTicketAdmissions } from "../ticket-admission.js";
import { buildAdmissionKey } from "../build-pipeline/index.js";
import { createProject } from "../storage/service.js";
import { applyTicketFence, guardReactivation } from "../ticket-fences.js";
import { TICKET_FENCE_LIMIT } from "../ticket-operations.js";
import {
  cleanupMachines,
  fleet,
  invoke,
  seed,
  setPhase,
  ticketInput,
  type Machine,
} from "./ticket-operations-test-support.js";

afterEach(cleanupMachines);

const admit = (home: Machine, args: Record<string, unknown>) =>
  invoke<BuildPipeline>(home.h, "launch_ticket_build", args);
const ledger = (home: Machine) =>
  home.h.storage.publicOperations.ticketOperations("ticket-admissions");
const ran = () => Promise.resolve("ran");

/** Holds `name` on `machine` until released, resolving `entered` when it is called. */
function hold(machine: Machine, name: string) {
  const real = machine.h.commands.get(name)!;
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const reached = new Promise<void>((resolve) => (entered = resolve));
  machine.h.commands.set(name, async (args, context) => {
    entered();
    await gate;
    return real(args, context);
  });
  return { reached, release, restore: () => machine.h.commands.set(name, real) };
}

test("a local admission still fencing copies is not settled by recovery or taken by a second launch", async () => {
  const { home, leaves, request } = await fleet(2);
  const [a, b] = [leaves[0]!, leaves[1]!];
  const old = await seed(a, ticketInput(a.project.id), "failed");
  const input = ticketInput(home.project.id);
  const fence = hold(a, "fence_ticket_build");
  let started = 0;
  const first = admitTicket(home.h.context, input, null, "first", (operationId) => {
    started++;
    return seed(home, input, "creating-environment", { ticketOperationId: operationId });
  });
  await fence.reached;
  // The row is saved and the copy is being fenced: nothing ran yet.
  await reconcileTicketAdmissions(home.h.context);
  expect(await ledger(home)).toEqual([expect.objectContaining({ state: "running" })]);
  await expect(admit(home, request(b))).rejects.toThrow("reserved");
  expect(b.started).toBe(0);
  fence.release();
  const pipeline = await first;
  expect(started).toBe(1);
  expect(await ledger(home)).toEqual([
    expect.objectContaining({ state: "running", pipelineId: pipeline.id }),
  ]);
  // Its fence stayed: the old copy cannot be restarted beside it.
  await expect(guardReactivation(a.h.storage, old.id, ran)).rejects.toThrow("newer build");
});

test("a complete copy is fenced too, so its step cannot be restarted beside the newer build", async () => {
  const { home, leaves, request } = await fleet(2);
  const [a, b] = [leaves[0]!, leaves[1]!];
  const done = await seed(a, ticketInput(a.project.id), "complete");
  expect(await guardReactivation(a.h.storage, done.id, ran)).toBe("ran");
  expect(await admit(home, request(b))).toMatchObject({ taskId: "issue" });
  await expect(guardReactivation(a.h.storage, done.id, ran)).rejects.toThrow("newer build");
  expect((await ledger(home))[0]!.fenced).toEqual([
    { nodeId: a.nodeId, projectId: a.project.id, pipelineId: done.id },
  ]);
});

test("a build that failed after the last read still counts once its machine is offline", async () => {
  const { home, leaves, request } = await fleet(2);
  const [a, b] = [leaves[0]!, leaves[1]!];
  // The scan before this start read A's project empty.
  const first = await admit(home, request(a));
  await setPhase(a, first, "failed");
  await reconcileTicketAdmissions(home.h.context);
  expect((await ledger(home))[0]).toMatchObject({ state: "failed", pipelineId: first.id });
  a.online = false;
  await expect(admit(home, request(b))).rejects.toThrow(`may hold ${first.id}`);
  // The admission ledger holds it even when the last read predates it.
  home.h.storage.publicOperations.editTicketOperations("ticket-evidence", (rows) => {
    for (const row of rows) {
      row.copies = [];
      row.readAt = 0;
    }
  });
  await expect(admit(home, request(b))).rejects.toThrow(`may hold ${first.id}`);
  expect(b.started).toBe(0);
  // A newer partial inventory cannot rule out the recorded dispatch either.
  home.h.storage.publicOperations.editTicketOperations("ticket-evidence", (rows) => {
    const read = rows.find((row) => row.nodeId === a.nodeId)!;
    read.readAt = Date.now() + 1;
    read.truncated = true;
  });
  await expect(admit(home, request(b))).rejects.toThrow(`may hold ${first.id}`);
  // Back online, a fresh read resolves it: the failed copy is fenced instead.
  a.online = true;
  expect(await admit(home, request(b))).toMatchObject({ taskId: "issue" });
  await expect(guardReactivation(a.h.storage, first.id, ran)).rejects.toThrow("newer build");
});

test("a launch into the same explicit checkout fences that checkout's failed build only", async () => {
  const { home } = await fleet(0);
  const input = ticketInput(home.project.id);
  const inCheckout = (environment: string) => ({ ...input, existingEnvironmentId: environment });
  const failedIn = (environment: string) =>
    seed(home, inCheckout(environment), "failed", {
      environmentId: environment,
      admissionKey: buildAdmissionKey(inCheckout(environment)),
    });
  const same = await failedIn("env-e");
  const other = await failedIn("env-f");
  await admitTicket(home.h.context, inCheckout("env-e"), null, "again", (operationId) =>
    seed(home, inCheckout("env-e"), "creating-environment", {
      environmentId: "env-e",
      ticketOperationId: operationId,
    }),
  );
  await expect(guardReactivation(home.h.storage, same.id, ran)).rejects.toThrow("newer build");
  expect(await guardReactivation(home.h.storage, other.id, ran)).toBe("ran");
});

test("another registration of the repository on the destination blocks a second build", async () => {
  const { home } = await fleet(0);
  const ssh = await home.h.storage.addProject(createProject("git@example.org:org/repository.git"));
  // An active build from before the ledger, in the SSH registration.
  await seed(home, ticketInput(ssh.id), "creating-environment");
  const input = ticketInput(home.project.id);
  let started = 0;
  await expect(
    admitTicket(home.h.context, input, null, "https", (operationId) => {
      started++;
      return seed(home, input, "creating-environment", { ticketOperationId: operationId });
    }),
  ).rejects.toThrow("reserved");
  expect(started).toBe(0);
});

test("a launch refused before dispatch can be retried under the same key", async () => {
  const { home, leaves, request } = await fleet(1);
  const a = leaves[0]!;
  const probe = a.h.commands.get("get_ticket_build_outcome")!;
  // The machine drops off right after answering the outcome probe.
  a.h.commands.set("get_ticket_build_outcome", async (args, context) => {
    const answer = await probe(args, context);
    a.online = false;
    return answer;
  });
  const launch = request(a);
  await expect(admit(home, launch)).rejects.toThrow("unavailable");
  expect((await ledger(home))[0]).toMatchObject({ state: "failed", stage: "rejected" });
  a.h.commands.set("get_ticket_build_outcome", probe);
  a.online = true;
  const started = await admit(home, launch);
  expect(a.started).toBe(1);
  expect(await ledger(home)).toEqual([
    expect.objectContaining({ key: expect.any(String), state: "running", pipelineId: started.id }),
  ]);
  // The key now replays the build it started.
  expect(await admit(home, launch)).toMatchObject({ id: started.id });
  expect(a.started).toBe(1);
  // Different choices under the same key are still refused.
  await expect(admit(home, { ...launch, agentType: "claude" })).rejects.toThrow("different");
});

test("a reservation held for a machine the operator removed is abandoned, not held forever", async () => {
  const { home, leaves, request } = await fleet(2);
  const [a, b] = [leaves[0]!, leaves[1]!];
  a.drop = true;
  const lost = request(a);
  await expect(admit(home, lost)).rejects.toThrow("unknown");
  await reconcileTicketAdmissions(home.h.context);
  // Still attached: unknown stays a fence.
  expect((await ledger(home))[0]).toMatchObject({ state: "unknown" });
  await expect(admit(home, request(b))).rejects.toThrow("unknown");
  a.forgotten = true;
  await reconcileTicketAdmissions(home.h.context);
  expect((await ledger(home))[0]).toMatchObject({ state: "failed", stage: "abandoned" });
  expect(await admit(home, request(b))).toMatchObject({ taskId: "issue" });
  await expect(admit(home, lost)).rejects.toThrow("was removed");
});

test("a registry never written or unreadable does not abandon an unreachable machine's reservation", async () => {
  const { home, leaves, request } = await fleet(2);
  const [a, b] = [leaves[0]!, leaves[1]!];
  a.drop = true;
  await expect(admit(home, request(a))).rejects.toThrow("unknown");
  a.forgotten = true;
  const nodes = home.h.context.nodes!;
  const registered = nodes.registeredNodeIds.bind(nodes);
  const unproven: Array<typeof nodes.registeredNodeIds> = [
    async () => null,
    async () => Promise.reject(new Error("registry unreadable")),
  ];
  for (const read of unproven) {
    nodes.registeredNodeIds = read;
    await reconcileTicketAdmissions(home.h.context);
    expect((await ledger(home))[0]).toMatchObject({ state: "unknown" });
    await expect(admit(home, request(b))).rejects.toThrow("unknown");
  }
  // A registry read whole that lacks the machine is what abandons it.
  nodes.registeredNodeIds = registered;
  await reconcileTicketAdmissions(home.h.context);
  expect((await ledger(home))[0]).toMatchObject({ state: "failed", stage: "abandoned" });
});

test("fences are never evicted: a full store prunes only fences whose build is gone", async () => {
  const { home } = await fleet(0);
  const storage = home.h.storage;
  const input = ticketInput(home.project.id);
  const held = await seed(home, input, "failed");
  const next = await seed(home, ticketInput(home.project.id, "next"), "failed");
  const fence = (pipelineId: string, operationId: string) => ({
    key: JSON.stringify([pipelineId, operationId]),
    pipelineId,
    projectId: home.project.id,
    operationId,
    controllerId: home.nodeId,
    createdAt: Date.now(),
  });
  storage.publicOperations.editTicketOperations("ticket-fences", (rows) => {
    for (let n = 0; n < TICKET_FENCE_LIMIT; n++) rows.push(fence(held.id, `op-${n}`));
  });
  const request = {
    controllerId: home.nodeId,
    projectId: home.project.id,
    pipelineId: next.id,
    operationId: "newest",
  };
  await expect(applyTicketFence(storage, request, false)).rejects.toThrow("too many fenced");
  const kept = await storage.publicOperations.ticketOperations("ticket-fences");
  expect(kept).toHaveLength(TICKET_FENCE_LIMIT);
  expect(kept[0]!.operationId).toBe("op-0");
  await expect(guardReactivation(storage, held.id, ran)).rejects.toThrow("newer build");
  // A fence whose build was deleted is obsolete and makes room.
  storage.publicOperations.editTicketOperations("ticket-fences", (rows) => {
    rows[1] = fence("deleted-build", "op-1");
  });
  expect(await applyTicketFence(storage, request, false)).toBe(true);
  const after = await storage.publicOperations.ticketOperations("ticket-fences");
  expect(after).toHaveLength(TICKET_FENCE_LIMIT);
  expect(after.some((row) => row.pipelineId === "deleted-build")).toBe(false);
  expect(after[0]!.operationId).toBe("op-0");
  await expect(guardReactivation(storage, next.id, ran)).rejects.toThrow("newer build");
});
