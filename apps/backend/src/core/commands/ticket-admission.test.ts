import { afterEach, expect, test } from "bun:test";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import {
  admitTicket,
  coordinateLaunch,
  DISPATCH_SETTLE_MS,
  reconcileTicketAdmissions,
} from "../ticket-admission.js";
import { isNotStarted } from "../ticket-admission-copies.js";
import { applyTicketFence, guardReactivation } from "../ticket-fences.js";
import {
  cleanupMachines,
  fleet,
  HINT,
  invoke,
  seed,
  setPhase,
  ticketInput,
  type Machine,
} from "./ticket-operations-test-support.js";

afterEach(cleanupMachines);

const admit = (home: Machine, args: Record<string, unknown>) =>
  invoke<BuildPipeline>(home.h, "admit_ticket_build", args);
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
  // A machine whose matching project was never read cannot be judged.
  c.summaryProjects = [
    { ref: { nodeId: c.nodeId, projectId: c.project.id }, repositoryHint: HINT },
  ];
  await expect(admit(home, request(b, "w"))).rejects.toThrow("never read");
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
  await expect(admit(home, request(b, "v"))).rejects.toThrow("not qualified");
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
  const { home } = await fleet(0);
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

test("the latest-attempt lookup still finds an earlier attempt that is running", async () => {
  const { home, leaves, request } = await fleet(2);
  const [a, b] = leaves as [(typeof leaves)[0], (typeof leaves)[0]];
  const running = await admit(home, request(a));
  const explicit = request(b);
  explicit.input.existingEnvironmentId = "checkout";
  const finished = await admit(home, explicit);
  await setPhase(b, finished, "complete");
  const status = await invoke(home.h, "get_ticket_admission", {
    nodeId: null,
    projectId: home.project.id,
    kind: "linear",
    ticketId: "issue",
  });
  expect(status).toMatchObject({
    state: "running",
    pipelineId: running.id,
    actions: ["open", "refresh"],
  });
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
  const { home, leaves } = await fleet(2);
  const [a, b] = leaves as [(typeof leaves)[0], (typeof leaves)[0]];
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
