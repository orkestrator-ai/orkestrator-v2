import { expect, test } from "bun:test";
import {
  NodeActionRequests,
  parseNodeActionApproval,
  type NodeActionRequest,
} from "./node-action-requests.js";

const input = {
  kind: "delete-environment" as const,
  targets: [{ nodeId: "bk_leaf", nodeName: "Leaf", environmentId: "e" }],
  requestedBy: {
    projectId: "p",
    coordinatorEnvironmentId: "coordinator:c:v",
    coordinatorTabId: "t",
  },
};

test("first-use list and concurrent creates share loading and ordered durable snapshots", async () => {
  let release!: (value: unknown) => void;
  let loads = 0;
  let durable: NodeActionRequest[] = [];
  const old = {
    ...input,
    requestId: "old",
    state: "pending",
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const actions = new NodeActionRequests({
    load: () => {
      loads++;
      return new Promise((resolve) => {
        release = resolve;
      });
    },
    save: async (requests) => {
      await new Promise((resolve) => setTimeout(resolve, requests.length === 2 ? 10 : 0));
      durable = structuredClone(requests);
    },
    emit: () => undefined,
    executors: {},
  });
  const listed = actions.list();
  const a = actions.create(input);
  const b = actions.create(input);
  release([old]);
  await Promise.all([listed, a, b]);
  expect(loads).toBe(1);
  expect((await actions.list()).map((entry) => entry.requestId)).toHaveLength(3);
  expect(durable.map((entry) => entry.requestId)).toEqual(
    (await actions.list()).map((entry) => entry.requestId),
  );
  expect(durable[0]!.requestId).toBe("old");
});

test("overlapping decisions execute once", async () => {
  let executions = 0;
  const actions = new NodeActionRequests({
    load: async () => [],
    save: async () => {},
    emit: () => {},
    executors: {
      "delete-environment": async () => {
        executions++;
        return { code: "deleted", message: "Deleted" };
      },
    },
  });
  const request = await actions.create(input);
  const results = await Promise.allSettled([
    actions.resolve(request.requestId, "approve"),
    actions.resolve(request.requestId, "approve"),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(executions).toBe(1);
});

test("approval parsing rejects malformed inputs and bounds paths, and trims locations", () => {
  for (const value of [false, 1, "approval", []]) {
    expect(() => parseNodeActionApproval(value)).toThrow("Expected approval");
  }
  for (const paths of ["file", [false], ["a".repeat(1025)], Array(2001).fill("file")]) {
    expect(() => parseNodeActionApproval({ paths })).toThrow("Expected paths");
  }
  expect(() => parseNodeActionApproval({ location: "x".repeat(1025) })).toThrow("location");
  expect(
    parseNodeActionApproval({
      location: "  /srv/site  ",
      paths: [".env", "config/"],
      rememberFiles: true,
      ignored: true,
    }),
  ).toEqual({ location: "/srv/site", paths: [".env", "config/"], rememberFiles: true });
  expect(parseNodeActionApproval(null)).toEqual({});
});

test("an approval covers merging only when it says so", () => {
  expect(parseNodeActionApproval({ merge: true })).toEqual({ merge: true });
  // Older clients send nothing; anything but `true` is no permission.
  expect(parseNodeActionApproval({ location: "/srv" }).merge).toBeUndefined();
  for (const merge of [false, "true", 1, null])
    expect(parseNodeActionApproval({ merge })).toEqual({ merge: false });
});

test("an approved request that waits stays approved, runs again when due and ends once", async () => {
  let durable: NodeActionRequest[] = [];
  let now = Date.parse("2026-01-01T00:00:00Z");
  let runs = 0;
  let saves = 0;
  let checksDone = false;
  const notified: string[] = [];
  const pullRequest = { url: "https://x/pull/1", openedAt: new Date(now).toISOString() };
  const options = {
    now: () => now,
    load: async () => structuredClone(durable),
    save: async (requests: NodeActionRequest[]) => {
      saves++;
      durable = structuredClone(requests);
    },
    emit: () => {},
    executors: {
      "update-agents-md": async (
        request: NodeActionRequest,
        _approval: unknown,
        hooks: { pullRequest(value: typeof pullRequest): Promise<void> },
      ) => {
        runs++;
        if (!request.pullRequest) await hooks.pullRequest(pullRequest);
        return checksDone
          ? { code: "pr-merged", message: "Merged", url: pullRequest.url }
          : { code: "pr-waiting", message: "Checks still run.", retryAfterMs: 120_000 };
      },
    },
    notify: async (request: NodeActionRequest) => {
      notified.push(request.state);
    },
  };
  let actions = new NodeActionRequests(options);
  await actions.create({ ...input, kind: "update-agents-md", requestId: "waits" });
  const waiting = await actions.resolve("waits", "approve", { merge: true });
  expect(waiting).toMatchObject({ state: "approved", result: { code: "pr-waiting" } });
  expect(durable[0]).toMatchObject({ state: "approved", approval: { merge: true }, pullRequest });
  // Not due yet: nothing runs, however often the timer fires.
  await actions.resumeInterrupted();
  expect(runs).toBe(1);
  // Due, with the same answer: it runs, and an unchanged record is not written again.
  now += 120_000;
  const written = saves;
  await actions.resumeInterrupted();
  expect([runs, saves]).toEqual([2, written]);
  expect(notified).toEqual([]);
  // A restart asks at once and goes on with the stored pull request.
  checksDone = true;
  actions = new NodeActionRequests(options);
  await actions.resumeInterrupted();
  await actions.resumeInterrupted();
  expect(runs).toBe(3);
  expect(notified).toEqual(["executed"]);
  expect(durable[0]).toMatchObject({ state: "executed", result: { code: "pr-merged" } });
});

test("a pull request counts as approved for merging only when the approval said so", async () => {
  const url = "https://github.com/acme/widgets/pull/9";
  const row = (requestId: string, extra: Partial<NodeActionRequest>): NodeActionRequest => ({
    ...input,
    requestId,
    kind: "update-agents-md",
    targets: [{ nodeId: "bk_self", nodeName: "Self", projectId: "p" }],
    createdAt: new Date().toISOString(),
    expiresAt: new Date().toISOString(),
    state: "executed",
    ...extra,
  });
  const asked = (rows: NodeActionRequest[], projectId = "p", pull = url) =>
    new NodeActionRequests({
      load: async () => rows,
      save: async () => {},
      emit: () => {},
      executors: {},
    }).approvedAgentsMdPullRequest(projectId, pull);
  const result = { code: "pr-not-merged", message: "m", url };
  const merging = row("a", { approval: { merge: true }, result });
  expect(await asked([merging])).toEqual({ covers: "merging" });
  // Which commit and branch the approval covers, once the pull request is known.
  const pullRequest = { url, headSha: "a".repeat(40), baseBranch: "main", openedAt: "" };
  expect(await asked([{ ...merging, pullRequest }])).toEqual({
    covers: "merging",
    headSha: pullRequest.headSha,
    baseBranch: "main",
  });
  expect(await asked([merging], "other-project")).toBeNull();
  expect(await asked([merging], "p", "https://github.com/acme/widgets/pull/10")).toBeNull();
  expect(await asked([row("b", { approval: { merge: false }, result })])).toEqual({
    covers: "opening",
  });
  // Approved before approvals could cover merging.
  expect(await asked([row("c", { approval: { changes: [] }, result })])).toEqual({
    covers: "opening",
  });
});

test("newer requests never push out a merge that waits, or one a coordinator may still finish", async () => {
  let durable: NodeActionRequest[] = [];
  let answer = "pr-waiting";
  const runs: string[] = [];
  const url = (requestId: string) => `https://github.com/acme/widgets/pull/${requestId}`;
  const options = {
    load: async () => structuredClone(durable),
    save: async (requests: NodeActionRequest[]) => {
      durable = structuredClone(requests);
    },
    emit: () => {},
    executors: {
      "update-agents-md": async (
        request: NodeActionRequest,
        _approval: unknown,
        hooks: {
          pullRequest(value: NonNullable<NodeActionRequest["pullRequest"]>): Promise<void>;
        },
      ) => {
        runs.push(request.requestId);
        await hooks.pullRequest({
          url: url(request.requestId),
          headSha: "a".repeat(40),
          baseBranch: "main",
          openedAt: new Date().toISOString(),
        });
        return {
          code: answer,
          message: "m",
          url: url(request.requestId),
          ...(answer === "pr-waiting" ? { retryAfterMs: 0 } : {}),
        };
      },
    },
  };
  let actions = new NodeActionRequests(options);
  const approve = async (requestId: string, code: string) => {
    answer = code;
    await actions.create({ ...input, kind: "update-agents-md", requestId });
    await actions.resolve(requestId, "approve", { merge: true });
  };
  await approve("1", "pr-waiting");
  await approve("2", "pr-not-merged");
  await approve("3", "pr-merged");
  for (let index = 0; index < 200; index += 1)
    await actions.create({ ...input, requestId: `newer-${index}` });
  // Also after the trimming a restart does.
  actions = new NodeActionRequests(options);
  expect(await actions.get("3")).toBeNull();
  expect(await actions.list()).toHaveLength(202);
  expect(await actions.approvedAgentsMdPullRequest("p", url("2"))).toMatchObject({
    covers: "merging",
    headSha: "a".repeat(40),
  });
  runs.length = 0;
  answer = "pr-merged";
  await actions.resumeInterrupted();
  expect(runs).toEqual(["1"]);
  expect(await actions.get("1")).toMatchObject({
    state: "executed",
    approval: { merge: true },
    result: { code: "pr-merged" },
  });
});

test("stable approval identities survive reload, reject changed payloads, and never reopen settled requests", async () => {
  let durable: NodeActionRequest[] = [];
  let notices = 0;
  const options = {
    load: async () => structuredClone(durable),
    save: async (requests: NodeActionRequest[]) => {
      durable = structuredClone(requests);
    },
    emit: () => {},
    executors: {},
    notify: async () => {
      notices++;
    },
  };
  let actions = new NodeActionRequests(options);
  const request = await actions.create({ ...input, requestId: "stable-approval" });
  actions = new NodeActionRequests(options);
  expect((await actions.create({ ...input, requestId: "stable-approval" })).requestId).toBe(
    request.requestId,
  );
  expect(await actions.list()).toHaveLength(1);
  await expect(
    actions.create({ ...input, requestId: "stable-approval", reason: "changed" }),
  ).rejects.toThrow("different payload");
  await actions.resolve(request.requestId, "reject");
  actions = new NodeActionRequests(options);
  expect(await actions.create({ ...input, requestId: "stable-approval" })).toMatchObject({
    state: "rejected",
  });
  expect(notices).toBe(1);
});

test("unattended runs take the limit and the record together, and never mail", async () => {
  let executions = 0;
  let notices = 0;
  const actions = new NodeActionRequests({
    load: async () => [],
    save: async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
    },
    emit: () => undefined,
    executors: {
      "switch-agent-account": async () => {
        executions++;
        return { code: "switched", message: "Switched." };
      },
    },
    notify: async () => {
      notices++;
    },
  });
  const run = (requestId: string) =>
    actions.runUnattended(
      {
        requestId,
        kind: "switch-agent-account",
        targets: [{ nodeId: "bk_leaf", nodeName: "Leaf", platform: "claude", accountId: "a" }],
        requestedBy: input.requestedBy,
        reason: "limit",
      },
      { count: 2, windowMs: 60_000, scope: () => true },
    );
  const outcomes = await Promise.all([run("one"), run("two"), run("three"), run("one")]);
  expect(executions).toBe(2);
  expect(notices).toBe(0);
  expect(outcomes.filter((outcome) => "overLimit" in outcome)).toEqual([
    { overLimit: { recent: 2 } },
  ]);
  const [listed] = await actions.list();
  expect(listed).toMatchObject({ authorizedBy: "standing-grant", state: "executed" });
  // The repeated requestId reported the first run instead of running again.
  expect(outcomes[3]).toMatchObject({ ran: false, request: { requestId: "one" } });
  expect(await actions.list({ pendingOnly: true })).toHaveLength(0);
  await expect(actions.resolve("one", "approve")).rejects.toThrow("already executed");
});

test("a self-timer's switch is recorded with the timer, outside the standing permission's limit", async () => {
  let executions = 0;
  const actions = new NodeActionRequests({
    load: async () => [],
    save: async () => {},
    emit: () => undefined,
    executors: {
      "switch-agent-account": async () => {
        executions++;
        return { code: "switched", message: "Switched." };
      },
    },
  });
  const switchInput = {
    kind: "switch-agent-account" as const,
    targets: [{ nodeId: "bk_leaf", nodeName: "Leaf", platform: "claude", accountId: "a" }],
    requestedBy: input.requestedBy,
  };
  const limit = { count: 1, windowMs: 60_000, scope: () => true };
  // The standing permission's one switch this hour.
  expect(
    await actions.runUnattended({ ...switchInput, requestId: "grant-1" }, limit),
  ).toMatchObject({
    ran: true,
  });
  const timer = { scheduleId: "s-1", userInstruction: "switch if limited", grantedAt: "t" };
  const ran = await actions.runUnattended(
    { ...switchInput, requestId: "timer-1", authorizedBy: "self-timer", selfTimer: timer },
    null,
  );
  expect(ran).toMatchObject({
    ran: true,
    request: { authorizedBy: "self-timer", selfTimer: timer, state: "executed" },
  });
  // The timer's switch did not use up, nor is it stopped by, the hourly limit.
  expect(await actions.runUnattended({ ...switchInput, requestId: "grant-2" }, limit)).toEqual({
    overLimit: { recent: 1 },
  });
  expect(executions).toBe(2);
  // The standing permission always has a limit.
  await expect(
    actions.runUnattended({ ...switchInput, requestId: "grant-3" }, null),
  ).rejects.toThrow("always limited");
});

test("unattended allowance survives unrelated eviction and reload; interrupted runs never replay", async () => {
  let durable: NodeActionRequest[] = [];
  let executions = 0;
  const options = {
    load: async () => structuredClone(durable),
    save: async (rows: NodeActionRequest[]) => {
      durable = structuredClone(rows);
    },
    emit: () => {},
    executors: {
      "switch-agent-account": async () => {
        executions++;
        return { code: "ok", message: "done" };
      },
    },
  };
  const actions = new NodeActionRequests(options);
  const switchInput = { ...input, kind: "switch-agent-account" as const };
  const limit = { count: 3, windowMs: 3_600_000, scope: () => true };
  for (let i = 0; i < 3; i++)
    await actions.runUnattended({ ...switchInput, requestId: "switch-" + i }, limit);
  for (let i = 0; i < 205; i++) await actions.create({ ...input, requestId: "ordinary-" + i });
  const restarted = new NodeActionRequests(options);
  expect(await restarted.runUnattended({ ...switchInput, requestId: "fourth" }, limit)).toEqual({
    overLimit: { recent: 3 },
  });
  durable[0]!.state = "approved";
  const interrupted = new NodeActionRequests(options);
  expect(
    await interrupted.runUnattended({ ...switchInput, requestId: "switch-0" }, limit),
  ).toMatchObject({
    ran: false,
    request: { state: "outcome-unknown", result: { code: "interrupted" } },
  });
  expect(executions).toBe(3);
  expect(String(durable[0]!.state)).toBe("outcome-unknown");
});

test("initial unattended save failure releases reservation and allows an exact retry", async () => {
  let fail = true;
  let executions = 0;
  const actions = new NodeActionRequests({
    load: async () => [],
    save: async () => {
      if (fail) throw new Error("disk failure");
    },
    emit: () => {},
    executors: {
      "switch-agent-account": async () => {
        executions++;
        return { code: "ok", message: "done" };
      },
    },
  });
  const request = { ...input, kind: "switch-agent-account" as const, requestId: "retry" };
  const limit = { count: 1, windowMs: 3_600_000, scope: () => true };
  await expect(actions.runUnattended(request, limit)).rejects.toThrow("disk failure");
  expect(await actions.get("retry")).toBeNull();
  expect(executions).toBe(0);
  fail = false;
  expect(await actions.runUnattended(request, limit)).toMatchObject({
    ran: true,
    request: { state: "executed" },
  });
});

test.each(["failed", "outcome-unknown"] as const)(
  "only definite failure releases allowance (%s)",
  async (state) => {
    const actions = new NodeActionRequests({
      load: async () => [],
      save: async () => {},
      emit: () => {},
      executors: {
        "switch-agent-account": async () => {
          if (state === "failed") throw new Error("refused");
          return { code: "unknown", message: "check target", outcomeUnknown: true };
        },
      },
    });
    const request = { ...input, kind: "switch-agent-account" as const, requestId: "first" };
    const limit = { count: 1, windowMs: 3_600_000, scope: () => true };
    expect(await actions.runUnattended(request, limit)).toMatchObject({ request: { state } });
    const next = await actions.runUnattended({ ...request, requestId: "next" }, limit);
    if (state === "failed") expect(next).toMatchObject({ ran: true });
    else expect(next).toEqual({ overLimit: { recent: 1 } });
  },
);

test("an approval waits for the route check and never runs once another decision landed", async () => {
  let executions = 0;
  const check = Promise.withResolvers<string | null>();
  const actions = new NodeActionRequests({
    load: async () => [],
    save: async () => {},
    emit: () => {},
    executors: {
      "delete-environment": async () => {
        executions++;
        return { code: "deleted", message: "Deleted" };
      },
    },
    unavailable: () => check.promise,
  });
  const request = await actions.create(input);
  const approval = actions.resolve(request.requestId, "approve");
  // The rejection needs no route and lands while the check runs.
  expect(await actions.resolve(request.requestId, "reject")).toMatchObject({ state: "rejected" });
  check.resolve(null);
  await expect(approval).rejects.toThrow("already rejected");
  expect(executions).toBe(0);
});

test("a check that throws never blocks an approval", async () => {
  const actions = new NodeActionRequests({
    load: async () => [],
    save: async () => {},
    emit: () => {},
    executors: { "delete-environment": async () => ({ code: "deleted", message: "Deleted" }) },
    unavailable: async () => {
      throw new Error("registry not ready");
    },
  });
  const request = await actions.create(input);
  expect((await actions.list({ pendingOnly: true }))[0]).not.toHaveProperty("approvalUnavailable");
  expect(await actions.resolve(request.requestId, "approve")).toMatchObject({ state: "executed" });
});

/** Requests over one saved file. `mail` decides what becomes of each mail. */
function deletions(mail: (request: NodeActionRequest) => Promise<void>) {
  const world = {
    durable: [] as NodeActionRequest[],
    now: Date.parse("2027-01-01T00:00:00Z"),
    failSave: false,
    runs: [] as Array<{ requestId: string; interrupted: boolean }>,
    sent: [] as string[],
    start: (): NodeActionRequests =>
      new NodeActionRequests({
        now: () => world.now,
        load: async () => structuredClone(world.durable),
        save: async (requests) => {
          await Bun.sleep(1);
          if (world.failSave) throw new Error("Disk is full");
          world.durable = structuredClone(requests);
        },
        emit: () => {},
        executors: {
          "delete-environment": async (request, _approval, { interrupted }) => {
            world.runs.push({ requestId: request.requestId, interrupted });
            return { code: "deleted", message: "Deleted" };
          },
        },
        notify: async (request) => {
          await mail(request);
          world.sent.push(`${request.requestId}:${request.state}`);
        },
      }),
  };
  return world;
}
const until = async (ready: () => boolean) => {
  for (let i = 0; i < 2_000 && !ready(); i += 1) await Bun.sleep(1);
  expect(ready()).toBe(true);
};

test("a save for another request cannot lose the mail about a deletion that ended", async () => {
  const blocked = Promise.withResolvers<void>();
  let block = true;
  const world = deletions(() => (block ? blocked.promise : Promise.resolve()));
  const actions = world.start();
  await actions.create({ ...input, requestId: "a" });
  const approving = actions.resolve("a", "approve");
  await until(() => world.durable[0]?.state === "executed");
  // Saves every record while the mail for "a" is still on its way.
  await actions.create({ ...input, requestId: "b" });
  expect(world.durable[0]).toMatchObject({
    state: "executed",
    mailPendingSince: expect.any(String),
  });
  // The node dies here, and the next one starts on that file.
  block = false;
  const next = world.start();
  await next.resumeInterrupted();
  await until(() => world.durable[0]?.mailPendingSince === undefined);
  expect(world.sent).toEqual(["a:executed"]);
  await next.resumeInterrupted();
  expect(world.sent).toEqual(["a:executed"]);
  expect(world.runs).toEqual([{ requestId: "a", interrupted: false }]);
  blocked.resolve();
  await approving;
});

test("mail about a deletion that could not be delivered is tried again, for a day", async () => {
  let refuse = true;
  const world = deletions(async () => {
    if (refuse) throw new Error("No mailbox");
  });
  const actions = world.start();
  await actions.create({ ...input, requestId: "a" });
  expect((await actions.resolve("a", "approve")).state).toBe("executed");
  expect(world.sent).toEqual([]);
  refuse = false;
  await actions.resumeInterrupted();
  await until(() => world.durable[0]?.mailPendingSince === undefined);
  expect(world.sent).toEqual(["a:executed"]);

  refuse = true;
  await actions.create({ ...input, requestId: "b" });
  await actions.resolve("b", "approve");
  world.now += 25 * 60 * 60_000;
  await actions.resumeInterrupted();
  await until(() => world.durable[1]?.mailPendingSince === undefined);
  expect(world.sent).toEqual(["a:executed"]);
});

test("an approval that could not be saved leaves the request pending, and nothing runs", async () => {
  const world = deletions(async () => {});
  const actions = world.start();
  await actions.create({ ...input, requestId: "a" });
  world.failSave = true;
  const approving = actions.resolve("a", "approve");
  // Nobody sees the decision before it is saved, and no second one is taken.
  expect((await actions.get("a"))?.state).toBe("pending");
  await expect(actions.resolve("a", "reject")).rejects.toThrow("already being decided");
  await expect(approving).rejects.toThrow("Disk is full");
  world.failSave = false;
  const stored = await actions.get("a");
  expect(stored?.state).toBe("pending");
  expect(stored).not.toHaveProperty("resolvedAt");
  await actions.create({ ...input, requestId: "b" });
  expect(world.durable.map((entry) => entry.state)).toEqual(["pending", "pending"]);
  await actions.resumeInterrupted();
  await world.start().resumeInterrupted();
  expect(world.runs).toEqual([]);
  expect(world.sent).toEqual([]);
  // It can be approved again.
  expect((await actions.resolve("a", "approve")).state).toBe("executed");
});

test("a restart recorded as approved runs once, and only after it is saved", async () => {
  const saving = Promise.withResolvers<void>();
  let saves = 0;
  let runs = 0;
  const actions = new NodeActionRequests({
    load: async () => [],
    save: async () => {
      saves += 1;
      if (saves === 1) throw new Error("Disk is full");
      if (saves === 2) await saving.promise;
    },
    emit: () => {},
    executors: {
      "restart-machines": async () => {
        runs += 1;
        return { code: "restarted", message: "Restarted" };
      },
    },
  });
  const restart = {
    requestId: "restart",
    targets: [{ nodeId: "bk_leaf", nodeName: "Leaf" }],
    requestedBy: input.requestedBy,
    machineRestarts: { machines: [{ nodeId: "bk_leaf", state: "waiting" as const }] },
  };
  await expect(actions.startApproved(restart)).rejects.toThrow("Disk is full");
  await actions.resumeInterrupted();
  expect(runs).toBe(0);

  const started = actions.startApproved(restart);
  await until(() => saves === 2);
  await actions.resumeInterrupted();
  expect(runs).toBe(0);
  saving.resolve();
  expect((await started).state).toBe("executed");
  await actions.resumeInterrupted();
  expect(runs).toBe(1);
});
