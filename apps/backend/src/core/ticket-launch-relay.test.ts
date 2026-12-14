import { afterEach, expect, test } from "bun:test";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { TICKET_LAUNCH_REQUESTED_EVENT } from "@orkestrator/protocol/contract/domains/events";
import { admitTicket } from "./ticket-admission.js";
import { isNotStarted } from "./ticket-admission-copies.js";
import { leafTicketLaunchRelay, TicketLaunchAdmitter } from "./ticket-launch-relay.js";
import {
  cleanupMachines,
  fleet,
  invoke,
  type Leaf,
  type Machine,
} from "./commands/ticket-operations-test-support.js";

/**
 * A leaf's own Kanban or Linear launch (its own window, or its own
 * `launch_ticket_build`) is admitted by its one command node and runs on the
 * leaf, so one build runs per ticket attempt across the fleet.
 */

const stops: Array<() => void> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  await cleanupMachines();
});

const ledger = (home: Machine) =>
  home.h.storage.publicOperations.ticketOperations("ticket-admissions");

/** Rings `home` whenever `leaf` announces a launch, as its event stream does. */
function follow(home: Machine, leaf: Leaf) {
  const nodes = home.h.context.nodes!;
  const admitter = new TicketLaunchAdmitter({
    selfId: async () => home.nodeId,
    isCommandNode: () => nodes.mode() === "command",
    link: (nodeId) => nodes.link(nodeId as never) as never,
    admit: (launch, nodeId) =>
      admitTicket(home.h.context, launch, nodeId, launch.requestId, undefined, launch),
  });
  const emit = leaf.h.context.emit;
  leaf.h.context.emit = ((def: { name: string }, payload: unknown) => {
    emit(def as never, payload as never);
    if (def.name === TICKET_LAUNCH_REQUESTED_EVENT)
      admitter.handleNodeEvent(def.name, payload, leaf.nodeId);
  }) as typeof emit;
  const relay = leafTicketLaunchRelay(leaf.h.context.nodes!);
  stops.push(
    () => admitter.dispose(),
    () => relay.dispose(),
  );
  return { admitter, relay };
}

test("a leaf's own board launch is admitted by its command node and runs on the leaf", async () => {
  const { home, leaves, request, calls } = await fleet(1);
  const [a] = leaves as [Leaf];
  follow(home, a);

  const launch = { ...request(a), nodeId: null };
  const started = await invoke<BuildPipeline>(a.h, "launch_ticket_build", launch);
  expect(a.started).toBe(1);
  expect(calls).toContain("execute_ticket_build");
  // The command node holds the reservation, for this leaf, under the launch's key.
  const [admission] = await ledger(home);
  expect(admission).toMatchObject({ nodeId: a.nodeId, pipelineId: started.id });
  const saved = (await a.h.storage.getBuildPipeline(started.id))!.snapshot as BuildPipeline;
  expect(saved.ticketOperationId).toBe(admission!.operationId);
  // The leaf keeps the receipt under the caller's own key.
  const receipt = await invoke<{ operation: { state: string; pipelineId: string } }>(
    a.h,
    "get_ticket_operation",
    { projectId: a.project.id, taskId: "issue", requestId: launch.requestId },
  );
  expect(receipt.operation).toMatchObject({ state: "succeeded", pipelineId: started.id });

  // A retry of the same request replays the admission; nothing starts twice.
  expect(await invoke(a.h, "launch_ticket_build", launch)).toMatchObject({ id: started.id });
  expect(a.started).toBe(1);
  // Another attempt at the same ticket is refused by the command node's reservation.
  await expect(invoke(a.h, "launch_ticket_build", { ...request(a), nodeId: null })).rejects.toThrow(
    "reserved",
  );
  expect(a.started).toBe(1);
  expect(await ledger(home)).toHaveLength(1);
});

test("the command node's refusal reaches the leaf's caller and starts nothing", async () => {
  const { home, leaves, request } = await fleet(1);
  const [a] = leaves as [Leaf];
  follow(home, a);

  const stale = { ...request(a), nodeId: null, revision: "2026-11-01T00:00:00.000Z" };
  await expect(invoke(a.h, "launch_ticket_build", stale)).rejects.toThrow("Ticket changed");
  expect(a.started).toBe(0);
  expect((await ledger(home)).at(-1)).toMatchObject({ state: "failed", stage: "rejected" });
});

test("a leaf without exactly one command node refuses at once, with nothing started", async () => {
  const { home, leaves, request } = await fleet(1);
  const [a] = leaves as [Leaf];
  follow(home, a);

  a.controllers = [home.nodeId, "bk_other"];
  const two = await invoke(a.h, "launch_ticket_build", { ...request(a), nodeId: null }).catch(
    (error: unknown) => error,
  );
  expect(String(two)).toContain("more than one command node");
  expect(isNotStarted(two)).toBe(true);

  a.controllers = [];
  const none = await invoke(a.h, "launch_ticket_build", { ...request(a), nodeId: null }).catch(
    (error: unknown) => error,
  );
  expect(String(none)).toContain("not attached to a command node");
  expect(isNotStarted(none)).toBe(true);
  expect(a.started).toBe(0);
  expect(await ledger(home)).toEqual([]);
});

test("a launch no command node takes is refused as not started, and the leaf never admits it", async () => {
  const { home, leaves, request } = await fleet(1);
  const [a] = leaves as [Leaf];
  // An older command node: it ignores the announcement.
  const relay = leafTicketLaunchRelay(a.h.context.nodes!);
  relay.claimMs = 20;
  stops.push(() => relay.dispose());

  const refused = await invoke(a.h, "launch_ticket_build", { ...request(a), nodeId: null }).catch(
    (error: unknown) => error,
  );
  expect(String(refused)).toContain("did not take the build request");
  expect(isNotStarted(refused)).toBe(true);
  expect(a.started).toBe(0);
  expect(await ledger(home)).toEqual([]);
  // A launch the command node could not run on another machine is refused here too.
  await expect(
    invoke(a.h, "launch_build_pipeline", {
      projectId: a.project.id,
      taskId: "issue",
      environmentType: "local",
      source: { type: "linear", issueId: "issue", issueIdentifier: "X-1" },
    }),
  ).rejects.toThrow("through the command node");
});

test("a taken launch is collected again until answered, so a restarted command node replays it", async () => {
  const { home, leaves, request, calls } = await fleet(1);
  const [a] = leaves as [Leaf];
  const relay = leafTicketLaunchRelay(a.h.context.nodes!);
  stops.push(() => relay.dispose());

  const launch = { ...request(a), nodeId: null };
  const waiting = invoke<BuildPipeline>(a.h, "launch_ticket_build", launch);
  // The first command node process took it and went away before answering.
  const collect = () =>
    invoke<{ launches: Array<{ requestId: string }> }>(a.h, "collect_ticket_launch_requests", {
      controllerId: home.nodeId,
    });
  let taken = await collect();
  for (let n = 0; n < 100 && !taken.launches.length; n++) {
    await Bun.sleep(5);
    taken = await collect();
  }
  expect(taken.launches.map((entry) => entry.requestId)).toEqual([launch.requestId]);
  // Another node cannot collect or answer it.
  await expect(
    invoke(a.h, "collect_ticket_launch_requests", { controllerId: "bk_other" }),
  ).rejects.toThrow("not attached");

  // The restarted command node collects it on reconnect and admits it.
  const { admitter } = follow(home, a);
  await admitter.collect(a.nodeId);
  const started = await waiting;
  expect(a.started).toBe(1);
  expect(calls.filter((name) => name === "answer_ticket_launch_request")).toHaveLength(1);
  expect((await ledger(home))[0]).toMatchObject({ pipelineId: started.id });
});
