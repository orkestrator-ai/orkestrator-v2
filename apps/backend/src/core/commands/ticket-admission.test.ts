import { afterEach, expect, test } from "bun:test";
import { Schema } from "effect";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import {
  buildInvokeEnvelope,
  decodeCommandArgs,
  type AnyCommandDef,
} from "@orkestrator/protocol/contract/command";
import {
  executeTicketBuildCommand,
  launchTicketBuildCommand,
} from "@orkestrator/protocol/contract/domains/pipelines";
import {
  admitTicket,
  coordinateLaunch,
  DISPATCH_SETTLE_MS,
  reconcileTicketAdmissions,
} from "../ticket-admission.js";
import { NODE_REFUSAL_CODES, NodeRefusalError } from "@orkestrator/protocol/command-nodes";
import { createProject } from "../storage/service.js";
import { NodeInvalidResponseError, NodeOutcomeUnknownError } from "../nodes/index.js";
import { REMOTE_ANSWER_MS } from "../remote-answer.js";
import { isNotStarted, MAX_EVIDENCE_COPIES, PEER_READ_MS } from "../ticket-admission-copies.js";
import { applyTicketFence, guardReactivation } from "../ticket-fences.js";
import {
  cleanupMachines,
  fleet,
  HINT,
  invoke,
  ISSUE_REVISION,
  seed,
  setPhase,
  REPOSITORY,
  ticketInput,
  type Machine,
} from "./ticket-operations-test-support.js";

afterEach(cleanupMachines);

const admit = (home: Machine, args: Record<string, unknown>) =>
  invoke<BuildPipeline>(home.h, "launch_ticket_build", args);
const ledger = (home: Machine) =>
  home.h.storage.publicOperations.ticketOperations("ticket-admissions");
const ran = () => Promise.resolve("ran");

test("initialising summaries still find a copy from before the ledger, and unreadable records fail closed", async () => {
  const { home, leaves, request } = await fleet(2);
  const [a, b] = leaves as [(typeof leaves)[0], (typeof leaves)[0]];
  const legacy = await seed(a, ticketInput(a.project.id), "creating-environment");
  await expect(admit(home, request(b))).rejects.toThrow(`reserved on ${a.nodeId} (${legacy.id})`);
  expect(b.started).toBe(0);
  expect(await ledger(home)).toEqual([]);

  await a.h.storage.deleteBuildPipeline(legacy.id);
  await a.h.storage.saveBuildPipeline("unreadable", a.project.id, "", 1, { broken: true }, 0);
  await expect(admit(home, request(b))).rejects.toThrow("unavailable");
  expect(b.started).toBe(0);
});

test("a build on another machine carries the test coverage mode it was launched with", async () => {
  const { home, leaves, request } = await fleet(1);
  const [leaf] = leaves as [(typeof leaves)[0]];
  const chosen = await admit(home, { ...request(leaf, "x"), reviewTestCoverage: "lenient" });
  expect(chosen.launchReviewTestCoverage).toBe("lenient");
  expect((await admit(home, request(leaf, "y"))).launchReviewTestCoverage).toBeUndefined();
});

test("a build on another machine keeps the test order it was launched with", async () => {
  const { home, leaves, request } = await fleet(1);
  const [leaf] = leaves as [(typeof leaves)[0]];
  const execute = leaf.h.commands.get("execute_ticket_build")!;
  const orders: unknown[] = [];
  leaf.h.commands.set("execute_ticket_build", async (args, context) => {
    orders.push(args.pipelineTestOrder);
    return execute(args, context);
  });
  await admit(home, { ...request(leaf, "x"), pipelineTestOrder: "before-review" });
  // Without a choice in the launch, the project on that machine decides.
  await admit(home, request(leaf, "y"));
  expect(orders).toEqual(["before-review", undefined]);
});

test("a node from before the test coverage mode runs a Lenient launch without it", async () => {
  /** `def` as a release that predates `reviewTestCoverage` declares it. */
  const older = <C extends AnyCommandDef>(def: C) => {
    const { reviewTestCoverage, ...fields } = def.args.fields;
    expect(reviewTestCoverage).toBeDefined();
    return { ...def, args: Schema.Struct(fields) } as unknown as C;
  };
  /** What an older node's handler receives when a current one sends `args`. */
  const receive = <C extends AnyCommandDef>(def: C, args: Record<string, unknown>) => {
    const envelope = buildInvokeEnvelope(def, args as never);
    const decoded = decodeCommandArgs(older(def), envelope.args, { critical: envelope.critical });
    if (decoded._tag === "Failure") throw decoded.failure;
    expect(decoded.success).not.toHaveProperty("reviewTestCoverage");
    return decoded.success as Record<string, unknown>;
  };
  const { home, leaves, request, calls } = await fleet(1);
  const [leaf] = leaves as [(typeof leaves)[0]];

  // An older command node drops the mode before it reaches the owner.
  const launch = { ...request(leaf, "x"), reviewTestCoverage: "lenient" };
  const admitted = await admit(home, receive(launchTicketBuildCommand, launch));
  expect(admitted.taskId).toBe("x");
  expect(admitted.launchReviewTestCoverage).toBeUndefined();

  // An older owner drops it on the hop from a current command node.
  const execute = leaf.h.commands.get("execute_ticket_build")!;
  const hops: Record<string, unknown>[] = [];
  leaf.h.commands.set("execute_ticket_build", async (args, context) => {
    hops.push(args);
    return execute(receive(executeTicketBuildCommand, args), context);
  });
  const run = await admit(home, { ...request(leaf, "y"), reviewTestCoverage: "lenient" });
  expect(hops).toEqual([expect.objectContaining({ reviewTestCoverage: "lenient" })]);
  expect(run.taskId).toBe("y");
  expect(run.launchReviewTestCoverage).toBeUndefined();
  expect(leaf.started).toBe(2);
  expect(calls.filter((name) => name === "execute_ticket_build")).toHaveLength(2);
});

test("an offline machine fences only the tickets it was last seen holding", async () => {
  const fixture = await fleet(3);
  const { home, leaves, request } = fixture;
  const [a, b, c] = leaves as [Machine & { online: boolean }, Machine, (typeof leaves)[0]];
  c.online = false;
  c.summaryProjects = [];
  await seed(a, ticketInput(a.project.id, "x"), "creating-environment");
  // The first read of A records what it holds.
  await expect(admit(home, request(b, "x"))).rejects.toThrow("reserved");
  a.online = false;
  expect(await admit(home, request(b, "y"))).toMatchObject({ taskId: "y" });
  await expect(admit(home, request(b, "x"))).rejects.toThrow("unavailable");
  // Evidence is durable: after a restart the summaries are empty again.
  await fixture.restartHome();
  expect(await admit(home, request(b, "z"))).toMatchObject({ taskId: "z" });
  await expect(admit(home, request(b, "x"))).rejects.toThrow("unavailable");
  // A shared project alone is no evidence of a competing build.
  c.summaryProjects = [
    { ref: { nodeId: c.nodeId, projectId: c.project.id }, repositoryHint: HINT },
  ];
  expect(await admit(home, request(b, "w"))).toMatchObject({ taskId: "w" });
  home.h.storage.publicOperations.editTicketOperations("ticket-evidence", (rows) => {
    rows.find((row) => row.nodeId === a.nodeId)!.truncated = true;
  });
  expect(await admit(home, request(b, "v"))).toMatchObject({ taskId: "v" });
  await expect(admit(home, request(b, "x"))).rejects.toThrow("may hold");
});

test("a connection lost reading pipelines falls back to known copies only on a non-destination", async () => {
  const { home, leaves, request } = await fleet(2);
  const [a, b] = [leaves[0]!, leaves[1]!];
  const old = await seed(a, ticketInput(a.project.id, "x"), "complete");
  expect(await admit(home, request(b, "w"))).toMatchObject({ taskId: "w" });
  a.h.commands.set("list_build_pipelines", async () => {
    throw new NodeOutcomeUnknownError("lost connection");
  });
  expect(await admit(home, request(b, "y"))).toMatchObject({ taskId: "y" });
  await expect(admit(home, request(a, "z"))).rejects.toThrow("lost connection");
  expect(a.started).toBe(0);
  await expect(admit(home, request(b, "x"))).rejects.toThrow(`may hold ${old.id}`);
});

test("machines that are not the destination are read together, each within a short limit", async () => {
  const { home, leaves, request, limits } = await fleet(3);
  const [slow, destination, other] = [leaves[0]!, leaves[1]!, leaves[2]!];
  const otherRead = Promise.withResolvers<void>();
  // Reading one machine after the other would never reach the second.
  slow.h.commands.set("get_projects", async () => {
    await otherRead.promise;
    throw new NodeOutcomeUnknownError("did not finish answering in time");
  });
  const projects = other.h.commands.get("get_projects")!;
  other.h.commands.set("get_projects", async (args, context) => {
    otherRead.resolve();
    return projects(args, context);
  });
  expect(await admit(home, request(destination, "y"))).toMatchObject({ taskId: "y" });

  const scans = limits.filter(
    ({ name }) => name === "get_projects" || name === "list_build_pipelines",
  );
  expect(new Set(scans.map(({ nodeId }) => nodeId)).size).toBe(3);
  for (const { nodeId, timeoutMs } of scans) {
    // The destination must answer, so it keeps the link's own limit.
    if (nodeId === destination.nodeId) expect(timeoutMs).toBeUndefined();
    else expect(timeoutMs).toBeWithin(1, PEER_READ_MS + 1);
  }
  // A coordinator's start still has most of its time after the scan.
  expect(PEER_READ_MS).toBeLessThan(REMOTE_ANSWER_MS / 2);
});

test("an unreadable answer from a responding peer stops the launch; a peer that cannot answer falls back", async () => {
  const { home, leaves, request } = await fleet(2);
  const [a, b] = [leaves[0]!, leaves[1]!];
  const old = await seed(a, ticketInput(a.project.id, "x"), "complete");
  expect(await admit(home, request(b, "w"))).toMatchObject({ taskId: "w" });
  const list = a.h.commands.get("list_build_pipelines")!;
  const projects = a.h.commands.get("get_projects")!;

  // A 200 whose body is malformed: the peer answered, so it is not offline.
  a.h.commands.set("list_build_pipelines", async () => {
    throw new NodeOutcomeUnknownError("did not finish answering", {
      cause: new NodeInvalidResponseError("The node returned malformed JSON."),
    });
  });
  await expect(admit(home, request(b, "y"))).rejects.toThrow("did not finish answering");
  a.h.commands.set("list_build_pipelines", list);
  a.h.commands.set("get_projects", async () => ({ not: "a list" }));
  await expect(admit(home, request(b, "y"))).rejects.toThrow("unavailable");
  expect(b.started).toBe(1);

  // Refusals, HTTP errors and a lost connection are the peer failing to
  // answer: unrelated work goes on, the same attempt is still blocked.
  for (const failure of [
    new NodeRefusalError(NODE_REFUSAL_CODES.nodeIsSubordinate, "refused"),
    new Error("The node answered HTTP 502."),
    new NodeOutcomeUnknownError("lost connection"),
  ]) {
    a.h.commands.set("get_projects", async () => {
      throw failure;
    });
    expect(await admit(home, request(b, `y-${b.started}`))).toMatchObject({
      taskId: `y-${b.started - 1}`,
    });
    await expect(admit(home, request(b, "x"))).rejects.toThrow(`may hold ${old.id}`);
  }
  // The destination itself must answer.
  await expect(admit(home, request(a, "z"))).rejects.toThrow("lost connection");
  a.h.commands.set("get_projects", projects);
  expect(a.started).toBe(0);
});

test("a copy past the evidence limit still blocks its attempt once its machine is offline", async () => {
  const { home, leaves, request } = await fleet(2);
  const [a, b] = [leaves[0]!, leaves[1]!];
  const list = a.h.commands.get("list_build_pipelines")!;
  const filler = Array.from({ length: MAX_EVIDENCE_COPIES }, (_, n) => ({
    snapshot: {
      id: `filler-${n}`,
      projectId: a.project.id,
      phase: "complete",
      source: { type: "kanban", taskId: `f${n}` },
      taskId: `f${n}`,
    },
  }));
  // Read last, after every copy the detailed evidence can hold.
  a.h.commands.set("list_build_pipelines", async (args, context) => [
    ...filler,
    ...((await list(args, context)) as unknown[]),
  ]);
  const legacy = await seed(a, ticketInput(a.project.id, "x"), "creating-environment");
  await expect(admit(home, request(b, "x"))).rejects.toThrow(
    `reserved on ${a.nodeId} (${legacy.id})`,
  );
  const [row] = (await home.h.storage.publicOperations.ticketOperations("ticket-evidence")).filter(
    (item) => item.nodeId === a.nodeId,
  );
  expect(row).toMatchObject({ truncated: false, overflow: [expect.any(String)] });
  expect(row!.copies).toHaveLength(MAX_EVIDENCE_COPIES);

  a.online = false;
  await expect(admit(home, request(b, "x"))).rejects.toThrow("may hold a copy");
  expect(await admit(home, request(b, "y"))).toMatchObject({ taskId: "y" });
  expect(b.started).toBe(1);
});

test("a connection lost partway through a machine keeps the projects it already read", async () => {
  const { home, leaves, request } = await fleet(2);
  const [a, b] = [leaves[0]!, leaves[1]!];
  // A second checkout of the same repository, read after the first.
  const second = await a.h.storage.addProject(createProject(`${REPOSITORY.slice(0, -4)}`));
  const list = a.h.commands.get("list_build_pipelines")!;
  const stale = await seed(a, ticketInput(a.project.id, "x"), "complete");
  // The first read records the complete copy in the first project.
  expect(await admit(home, request(b, "w"))).toMatchObject({ taskId: "w" });
  await a.h.storage.deleteBuildPipeline(stale.id);
  a.h.commands.set("list_build_pipelines", async (args, context) => {
    if (args.projectId === second.id) throw new NodeOutcomeUnknownError("lost connection");
    return list(args, context);
  });
  // The fresh read of the first project shows no copy, so the old one does not block.
  expect(await admit(home, request(b, "x"))).toMatchObject({ taskId: "x" });

  // A copy the fresh read found is fenced on its machine as usual.
  const failed = await seed(a, ticketInput(a.project.id, "v"), "failed");
  expect(await admit(home, request(b, "v"))).toMatchObject({ taskId: "v" });
  await expect(guardReactivation(a.h.storage, failed.id, ran)).rejects.toThrow("newer build");
  expect(b.started).toBe(3);
});

test("a newer admission fences a failed copy against restart, and releases it if it never ran", async () => {
  const { home, leaves, request } = await fleet(2);
  const [a, b] = leaves as [(typeof leaves)[0], (typeof leaves)[0]];
  const old = await seed(a, ticketInput(a.project.id), "failed");
  expect(await guardReactivation(a.h.storage, old.id, ran)).toBe("ran");
  expect(await admit(home, request(b))).toMatchObject({ taskId: "issue" });
  await expect(guardReactivation(a.h.storage, old.id, ran)).rejects.toThrow("newer build");

  // A copy that is no longer failed cannot be fenced.
  const restarted = await seed(a, ticketInput(a.project.id, "r"), "failed");
  await setPhase(a, restarted, "creating-environment");
  const fence = { controllerId: home.nodeId, projectId: a.project.id, pipelineId: restarted.id };
  expect(await applyTicketFence(a.h.storage, { ...fence, operationId: "op" }, false)).toBe(false);
  await expect(admit(home, request(b, "r"))).rejects.toThrow("reserved");

  // The destination refuses before saving anything: its reason is shown,
  // the old copy is unfenced and the reservation is released.
  const third = await seed(a, ticketInput(a.project.id, "v"), "failed");
  b.refuse = new Error("Agent codex is not qualified");
  await expect(admit(home, request(b, "v"))).rejects.toThrow("Build could not start");
  expect(await guardReactivation(a.h.storage, third.id, ran)).toBe("ran");
  expect((await ledger(home)).at(-1)).toMatchObject({ state: "failed", stage: "rejected" });
  b.refuse = undefined;
  expect(await admit(home, request(b, "v"))).toMatchObject({ taskId: "v" });
});

test("a machine attached to two command nodes refuses ticket builds", async () => {
  const { home, leaves, request } = await fleet(2);
  const [a, b] = leaves as [(typeof leaves)[0], (typeof leaves)[0]];
  b.controllers.push(a.nodeId);
  await expect(admit(home, request(b))).rejects.toThrow("more than one command node");
  expect(b.started).toBe(0);
  expect(await admit(home, request(a))).toMatchObject({ taskId: "issue" });
});

test("a deleted pipeline or a dispatch that never arrived releases its reservation", async () => {
  const { home, leaves, request } = await fleet(2);
  const [a, b] = leaves as [(typeof leaves)[0], (typeof leaves)[0]];
  const first = await admit(home, request(a));
  await a.h.storage.deleteBuildPipeline(first.id);
  await reconcileTicketAdmissions(home.h.context);
  expect((await ledger(home))[0]).toMatchObject({ state: "failed", stage: "absent" });
  expect(await admit(home, request(b))).toMatchObject({ taskId: "issue" });

  a.drop = true;
  await expect(admit(home, request(a, "q"))).rejects.toThrow("unknown");
  a.drop = false;
  await reconcileTicketAdmissions(home.h.context);
  // Too recent to rule out a late arrival.
  expect((await ledger(home)).at(-1)).toMatchObject({ state: "unknown" });
  await expect(admit(home, request(b, "q"))).rejects.toThrow("unknown");
  home.h.storage.publicOperations.editTicketOperations("ticket-admissions", (rows) => {
    rows.at(-1)!.dispatchedAt = Date.now() - DISPATCH_SETTLE_MS - 1;
  });
  await reconcileTicketAdmissions(home.h.context);
  expect((await ledger(home)).at(-1)).toMatchObject({ state: "failed", stage: "absent" });
  expect(await admit(home, request(b, "q"))).toMatchObject({ taskId: "q" });
});

test("a local start refused before saving releases the ticket for a corrected start", async () => {
  const { home, leaves } = await fleet(1);
  const peer = leaves[0]!;
  peer.online = false;
  peer.summaryProjects = [
    { ref: { nodeId: peer.nodeId, projectId: peer.project.id }, repositoryHint: HINT },
  ];
  const input = ticketInput(home.project.id);
  await expect(
    admitTicket(home.h.context, input, null, "first", async () => {
      throw new Error("Agent is not qualified");
    }),
  ).rejects.toThrow("not qualified");
  const started = await admitTicket(home.h.context, input, null, "second", (operationId) =>
    seed(home, input, "creating-environment", { ticketOperationId: operationId }),
  );
  expect(started).toMatchObject({ taskId: "issue" });
});

test("the destination resolves an admitted launch at its revision and keeps the receipt under the caller's key", async () => {
  const { home, leaves, request, calls } = await fleet(1);
  const [a] = leaves as [(typeof leaves)[0]];

  // The ticket changed since the user saw it: the owner refuses before
  // starting anything, and the reservation is released.
  const stale = { ...request(a), revision: "2026-11-01T00:00:00.000Z" };
  await expect(admit(home, stale)).rejects.toThrow("Ticket changed");
  expect(a.started).toBe(0);
  expect((await ledger(home)).at(-1)).toMatchObject({ state: "failed", stage: "rejected" });

  const launch = request(a);
  const started = await admit(home, launch);
  expect(a.started).toBe(1);
  // The owner froze the content itself, at the revision the launch named.
  const saved = (await a.h.storage.getBuildPipeline(started.id))!.snapshot as BuildPipeline;
  expect(saved.taskSnapshot.sourceRevision).toBe(ISSUE_REVISION);
  expect(saved.ticketOperationId).toBe((await ledger(home)).at(-1)!.operationId);
  // The owner's receipt answers the caller's own key.
  const receipt = await invoke<{ operation: { state: string; pipelineId: string } }>(
    a.h,
    "get_ticket_operation",
    { projectId: a.project.id, taskId: "issue", requestId: launch.requestId },
  );
  expect(receipt.operation).toMatchObject({ state: "succeeded", pipelineId: started.id });

  // A replay of the key returns the same build without dispatching again.
  const dispatched = calls.filter((name) => name === "execute_ticket_build").length;
  expect(await admit(home, launch)).toMatchObject({ id: started.id });
  expect(calls.filter((name) => name === "execute_ticket_build")).toHaveLength(dispatched);
  expect(a.started).toBe(1);
});

// A leaf's own launch is relayed to its command node: ticket-launch-relay.test.ts.
test("only a revision-bound launch is dispatched to another machine", async () => {
  const { home, leaves } = await fleet(1);
  const [a] = leaves as [(typeof leaves)[0]];
  const refused = await admitTicket(
    home.h.context,
    ticketInput(a.project.id),
    a.nodeId,
    "complete-input",
  ).catch((error: unknown) => error);
  expect(isNotStarted(refused)).toBe(true);
  expect(a.started).toBe(0);
  expect(await ledger(home)).toEqual([]);
});

test("coordinator launches recover by association, release definite failures and respect board reservations", async () => {
  const { home } = await fleet(0);
  const projectId = home.project.id;
  const base = { delegationBaseBranch: "main", delegationBaseCommit: "a".repeat(40) };
  const coordinator = (ticketId: string) => ({
    ...ticketInput(projectId, ticketId, "kanban"),
    ...base,
  });
  const launch = (
    ticketId: string,
    association: string,
    dispatch: () => Promise<BuildPipeline>,
    prepared = coordinator(ticketId),
  ) =>
    coordinateLaunch(
      home.h.context,
      projectId,
      projectId,
      null,
      prepared,
      association,
      { taskId: ticketId },
      dispatch,
    );
  const save = (ticketId: string, association: string) =>
    seed(home, coordinator(ticketId), "creating-environment", {
      coordinatorLaunchId: association,
    });

  // A lost answer is recovered by association, even after defaults and the
  // ticket's text changed: the identity is the coordinator's own request.
  await expect(
    launch("t1", "assoc-1", async () => {
      await save("t1", "assoc-1");
      throw new Error("lost answer");
    }),
  ).rejects.toThrow("lost answer");
  let calls = 0;
  const recovered = await launch(
    "t1",
    "assoc-1",
    async () => {
      calls++;
      return save("t1", "assoc-1");
    },
    { ...coordinator("t1"), taskTitle: "Edited", reviewers: [] },
  );
  expect(recovered).toMatchObject({ coordinatorLaunchId: "assoc-1" });
  expect(calls).toBe(0);

  // A start refused before saving is a definite failure: a new association runs.
  const refused = await launch("t2", "assoc-2", async () => {
    throw new Error("Agent is not qualified");
  }).catch((error: unknown) => error);
  expect(isNotStarted(refused)).toBe(true);
  expect(await launch("t2", "assoc-3", () => save("t2", "assoc-3"))).toMatchObject({
    coordinatorLaunchId: "assoc-3",
  });

  const required = await launch("t3", "assoc-4", async () => {
    throw Object.assign(new Error("not a ticket"), { code: "coordinator-build-ticket-required" });
  }).catch((error: unknown) => error);
  expect(required).toBeInstanceOf(Error);
  expect((await ledger(home)).find((row) => row.operationId === "assoc-4")).toMatchObject({
    state: "failed",
    stage: "rejected",
  });

  // The Build button already holds this attempt.
  const button = { ...coordinator("t4") };
  await admitTicket(home.h.context, button, null, "button", (operationId) =>
    seed(home, button, "creating-environment", { ticketOperationId: operationId }),
  );
  const conflict = await launch("t4", "assoc-5", () => save("t4", "assoc-5")).catch(
    (error: unknown) => error,
  );
  expect(conflict).toBeInstanceOf(Error);
  expect((conflict as Error).message).toContain("reserved");
  expect(isNotStarted(conflict)).toBe(true);
});

test("a coordinator launch to another machine reads its copies and needs outcome reads", async () => {
  const { home, leaves } = await fleet(3);
  const [a, b, offline] = [leaves[0]!, leaves[1]!, leaves[2]!];
  offline.online = false;
  offline.summaryProjects = [
    { ref: { nodeId: offline.nodeId, projectId: offline.project.id }, repositoryHint: HINT },
  ];
  const base = { delegationBaseBranch: "main", delegationBaseCommit: "a".repeat(40) };
  const input = { ...ticketInput(b.project.id, "t", "kanban"), ...base };
  await seed(a, { ...ticketInput(a.project.id, "t", "kanban"), ...base }, "creating-environment");
  const launch = (association: string) =>
    coordinateLaunch(
      home.h.context,
      home.project.id,
      b.project.id,
      b.nodeId,
      input,
      association,
      { taskId: "t" },
      () => seed(b, input, "creating-environment", { coordinatorLaunchId: association }),
    );
  const duplicate = await launch("c-1").catch((error: unknown) => error);
  expect((duplicate as Error).message).toContain(`reserved on ${a.nodeId}`);
  expect(isNotStarted(duplicate)).toBe(true);

  // A destination that cannot answer outcome reads is refused before dispatch.
  const old = b.h.commands.get("get_ticket_build_outcome")!;
  b.h.commands.delete("get_ticket_build_outcome");
  await a.h.storage.deleteBuildPipeline(
    ((await a.h.storage.listBuildPipelines(a.project.id))[0]!.snapshot as BuildPipeline).id,
  );
  const unsupported = await launch("c-2").catch((error: unknown) => error);
  expect(isNotStarted(unsupported)).toBe(true);
  b.h.commands.set("get_ticket_build_outcome", old);
  expect(await launch("c-3")).toMatchObject({ coordinatorLaunchId: "c-3" });
});

test("Create & Build is admitted on a command node, and a leaf saves nothing when asked to build", async () => {
  const { home, leaves } = await fleet(1);
  const [a] = leaves as [(typeof leaves)[0]];
  Object.assign(home.h.context, {
    buildPipelines: {
      start: (
        input: Parameters<typeof seed>[1],
        _coordinator: unknown,
        ticketOperationId: string,
        reservedId: string,
      ) => seed(home, input, "creating-environment", { id: reservedId, ticketOperationId }),
    },
  });
  type Snapshot = {
    installationId: string;
    namespace: string;
    operation: { state: string; ticketId?: string; pipelineId?: string } | null;
  };
  const create = async (machine: Machine, requestId: string) => {
    const owner = await invoke<Snapshot>(machine.h, "get_ticket_operation", {
      projectId: machine.project.id,
      requestId,
    });
    return invoke<Snapshot>(machine.h, "create_complete_ticket", {
      projectId: machine.project.id,
      requestId,
      namespace: owner.namespace,
      installationId: owner.installationId,
      title: "Ticket",
      description: "",
      acceptanceCriteria: "",
      images: [],
      build: { environmentType: "local", agentType: "codex", includeComments: false },
    });
  };

  await expect(create(a, "leaf")).rejects.toThrow("through the command node");
  expect(await a.h.storage.kanban.findKanbanTaskByRequestId(a.project.id, "leaf")).toBeNull();
  expect(a.started).toBe(0);

  let snapshot = await create(home, "home");
  for (let n = 0; n < 100 && snapshot.operation?.state !== "succeeded"; n++) {
    await Bun.sleep(5);
    snapshot = await invoke<Snapshot>(home.h, "get_ticket_operation", {
      projectId: home.project.id,
      requestId: "home",
    });
  }
  expect(snapshot.operation).toMatchObject({ state: "succeeded" });
  const [admission] = await ledger(home);
  expect(admission).toMatchObject({
    nodeId: home.nodeId,
    pipelineId: snapshot.operation!.pipelineId,
  });
  const saved = (await home.h.storage.getBuildPipeline(snapshot.operation!.pipelineId!))!
    .snapshot as BuildPipeline;
  expect(saved).toMatchObject({
    taskId: snapshot.operation!.ticketId,
    ticketOperationId: admission!.operationId,
  });
});

test("a command node replays a story ticket's launch under the original request id", async () => {
  const { home } = await fleet(0);
  const projectId = home.project.id;
  const task = await home.h.storage.kanban.addKanbanTask(projectId, "Story ticket", "Implement");
  let starts = 0;
  Object.assign(home.h.context, {
    buildPipelines: {
      start: (
        input: Parameters<typeof seed>[1],
        _coordinator: unknown,
        ticketOperationId: string,
        reservedId: string,
      ) => {
        starts++;
        return seed(home, input, "creating-environment", { id: reservedId, ticketOperationId });
      },
    },
  });
  const lookup = { projectId, taskId: task.id, requestId: "story-build" };
  const request = {
    ...lookup,
    revision: task.updatedAt ?? task.createdAt,
    source: { type: "kanban", taskId: task.id },
    environmentType: "local",
    agentType: "codex",
    includeComments: true,
  };
  const pipeline = await admit(home, request);
  expect(await admit(home, request)).toMatchObject({ id: pipeline.id });
  expect(starts).toBe(1);
  expect(await invoke(home.h, "get_ticket_operation", lookup)).toMatchObject({
    operation: { state: "succeeded", ticketId: task.id, pipelineId: pipeline.id },
  });
});
