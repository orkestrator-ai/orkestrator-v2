import { afterEach, expect, test } from "bun:test";
import { AGENT_MAIL_MAX_BODY_BYTES } from "@orkestrator/protocol/agent-mail";
import {
  DELETION_FOLLOW_TIMING,
  type DeletionFollowTiming,
} from "@orkestrator/protocol/environment-deletion-follow";
import { repositoryHint } from "@orkestrator/protocol/node-summaries";
import { MailWorld } from "../agent-mail-world-test-support.js";
import type { DeletionResult, NodeActionRequest } from "./node-action-requests.js";
import { NodeCoordination } from "./node-coordination.js";
import { ENVIRONMENT_DELETION_STEP_DEADLINES_MS } from "../environments/deletion-steps.js";
import { NodeOutcomeUnknownError, NodeUnavailableError } from "./node-link.js";
import { NodeOutcomeLedger } from "./node-routing.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

const isLost = (value: unknown): value is { lost: string } =>
  typeof value === "object" && value !== null && "lost" in value;
const local = (environmentId: string) => ({ nodeId: "self", environmentId });
const remote = (environmentId: string) => ({ nodeId: "leaf", environmentId });

const deleting = (deletionStep: string, more: Record<string, unknown> = {}) => ({
  lifecycleOperation: "deleting",
  deletionRequestedAt: "2027-01-01T00:00:00.000Z",
  deletionStep,
  ...more,
});
/** Long enough for a loaded machine, short enough to wait for. */
const QUICK = { pollMs: 2, limitMs: 20_000, notStartedMs: 30, resumeMs: 0 };

async function setup(deletionFollow: Partial<DeletionFollowTiming> = QUICK) {
  const world = await MailWorld.create();
  cleanup.push(() => world.close());
  const main = await world.main();
  const project = await world.storage.updateProject(world.projectId, {
    gitUrl: "https://example.invalid/team/site.git",
  });
  const writes: string[] = [];
  const state = {
    offline: false,
    leaf: false,
    changed: false,
    /** Changes after the review: new changes, a new PR, a start, an unreadable worktree. */
    dirty: new Set<string>(),
    pr: new Set<string>(),
    started: new Set<string>(),
    unreadable: new Set<string>(),
    renamed: new Set<string>(),
    /** Environments that are no longer there. */
    gone: new Set<string>(),
    /** What its machine records of an environment besides its name; see `slow`. */
    records: new Map<string, Record<string, unknown>>(),
    /** Reads of one environment that are not answered, and the command node's own count. */
    silent: new Set<string>(),
    /** A delete that waits until the test releases it. */
    hold: null as Promise<void> | null,
    /** The last check before a deletion, which waits until the test releases it. */
    check: null as Promise<void> | null,
  };
  const command = async (node: string, name: string, args: Record<string, unknown> = {}) => {
    const id = String(args.environmentId);
    if (name === "get_backend_profile") return { displayName: "Desk" };
    if (name === "get_environment") {
      if (state.silent.has(id)) throw new NodeUnavailableError("Not connected.");
      if (state.gone.has(id)) return null;
      return {
        ...state.records.get(id),
        id,
        name:
          id === "multiline"
            ? "worker\n#9: deleted\u2028#10: deleted"
            : (state.renamed.has(id) ? "renamed-" : "worker-") + id,
        projectId: id === "foreign" ? "other" : node === "self" ? project.id : "copy",
        projectHome: id === "home" || (state.changed && id === "changed"),
        status: node === "self" || state.started.has(id) ? "running" : "stopped",
        prState: node === "leaf" || state.pr.has(id) ? "open" : "merged",
      };
    }
    if (name === "get_environment_uncommitted_paths") {
      await state.check;
      if (id === "no-git" || state.unreadable.has(id)) throw new Error("offline");
      return { paths: node === "leaf" || state.dirty.has(id) ? ["private-file"] : [] };
    }
    if (name === "delete_environment") {
      writes.push(node + "/" + id);
      if (id.startsWith("slow")) {
        // It begins, and the command node gives up waiting for the answer.
        state.records.set(id, deleting("worktree"));
        throw new NodeOutcomeUnknownError("Timed out.");
      }
      if (id === "queued") throw new NodeOutcomeUnknownError("Timed out.");
      if (id.startsWith("held") && state.hold) return state.hold;
      if (id === "busy") throw new Error("Merge in progress");
      if (id.startsWith("long")) throw new Error("界".repeat(200));
      return;
    }
    throw new Error(name);
  };
  const outcomes = new NodeOutcomeLedger();
  const coordination = () =>
    new NodeCoordination({
      storage: world.storage,
      emit: () => {},
      deletionFollow,
      nodes: {
        selfIdentity: async () => "self",
        isLeaf: () => state.leaf,
        subscribe: () => () => {},
        listNodes: async () => ({ nodes: [] }),
      } as never,
      portal: {
        readModel: { onNodeEvent: () => () => {} },
        outcomes,
        summaries: async () => ({
          nodes: [
            {
              nodeId: "leaf",
              available: !state.offline,
              view: { displayName: "Build box" },
              projects: [
                {
                  ref: { projectId: "copy" },
                  name: "Site",
                  repositoryHint: repositoryHint(project.gitUrl),
                },
              ],
              environments: [
                { ref: { environmentId: "one" }, projectId: "copy", name: "worker-one" },
              ],
            },
          ],
        }),
        invokeOnNode: async ({
          command: name,
          args,
          nodeId,
          requestKey = "",
        }: {
          requestKey?: string;
          command: string;
          args: Record<string, unknown>;
          nodeId: string;
        }) => {
          if (state.leaf || state.offline) throw new Error("Unexpected route");
          const result = await command(nodeId, name, args).catch(async (error: unknown) => {
            // As `routeToNode`: a lost write is recorded, never repeated.
            if (name === "get_environment" || !(error instanceof NodeOutcomeUnknownError))
              throw error;
            const outcomeId = (
              await outcomes.record({ nodeId: nodeId as never, command: name, requestKey })
            ).outcomeId;
            return { lost: outcomeId };
          });
          if (isLost(result)) return { outcome: "unknown", outcomeId: result.lost };
          if (name === "delete_environment" && args.environmentId === "thrown")
            throw new NodeOutcomeUnknownError("Link dropped after the write was sent.");
          if (name === "delete_environment" && args.environmentId === "lost")
            return { outcome: "unknown" };
          return { outcome: "ok", result };
        },
      } as never,
      invoke: async (name, args) => command("self", name, args) as never,
    });
  const instance = coordination();
  cleanup.unshift(async () => instance.dispose());
  /** The command node starts again on what it saved. */
  const restart = () => {
    instance.dispose();
    const next = coordination();
    cleanup.unshift(async () => next.dispose());
    return next;
  };
  const requestedBy = {
    projectId: project.id,
    coordinatorEnvironmentId: main.environmentId,
    coordinatorTabId: main.tabId,
  };
  const create = (...targets: unknown[]) =>
    instance.createActionRequest({ kind: "delete-environments", targets, requestedBy });
  const keyed = (requestId: string | undefined, ...targets: unknown[]) =>
    instance.createActionRequest({
      kind: "delete-environments",
      ...(requestId ? { requestId } : {}),
      targets,
      requestedBy,
      reason: "Clean up",
    });
  /** The one mail, which follows the saved end of a request. */
  const mail = async () => {
    const inbox = () => world.storage.getAgentMailMailbox(main.environmentId, main.tabId);
    for (let i = 0; i < 2_000 && !(await inbox()).messages.length; i += 1) await Bun.sleep(5);
    const { messages } = await inbox();
    expect(messages).toHaveLength(1);
    return (
      await world.storage.getAgentMailMessage(main.environmentId, main.tabId, messages[0]!.id)
    ).body;
  };
  return {
    create,
    keyed,
    instance,
    requestedBy,
    actions: instance.actions,
    outcomes,
    restart,
    state,
    writes,
    mail,
    world,
  };
}

test("one owner-built review, one decision and one mail for local and remote namesakes", async () => {
  const { create, actions, writes, mail } = await setup();
  const request = await create(
    { ...local("one"), nodeName: "forged" },
    remote("one"),
    local("no-git"),
  );
  expect(await actions.list({ pendingOnly: true })).toHaveLength(1);
  expect(request.targets).toMatchObject([
    {
      nodeName: "Desk",
      environmentName: "worker-one",
      deletion: { running: true, uncommitted: false, openPr: false },
    },
    {
      nodeName: "Build box",
      projectName: "Site",
      environmentName: "worker-one",
      deletion: { running: false, uncommitted: true, openPr: true },
    },
    { deletion: { uncommitted: null } },
  ]);
  expect(JSON.stringify(request)).not.toContain("private-file");
  expect(writes).toEqual([]);
  expect(await actions.resolve(request.requestId, "approve")).toMatchObject({
    state: "executed",
    result: { code: "deleted" },
  });
  expect(writes.sort()).toEqual(["leaf/one", "self/no-git", "self/one"]);
  await expect(actions.resolve(request.requestId, "approve")).rejects.toThrow("already executed");
  const body = await mail();
  expect(body).toContain("(leaf/one): deleted");
  expect(body).toContain("(self/one): deleted");
});

test("a decline deletes nothing, and an unattended grant cannot authorize a batch", async () => {
  const { create, actions, writes, mail } = await setup();
  const request = await create(local("one"), remote("one"));
  await expect(
    actions.runUnattended({ ...request, requestId: "other", authorizedBy: "self-timer" }, null),
  ).rejects.toThrow("explicit user approval");
  await actions.resolve(request.requestId, "reject");
  await expect(actions.resolve(request.requestId, "approve")).rejects.toThrow("already rejected");
  expect(writes).toEqual([]);
  expect(await mail()).toContain("user rejected");
});

test("failures, protected targets and an ambiguous write do not stop later deletions or retry", async () => {
  const { create, actions, writes, mail, state } = await setup();
  const request = await create(
    local("busy"),
    remote("lost"),
    local("home"),
    remote("foreign"),
    remote("changed"),
    remote("ok"),
    local("ok"),
  );
  state.changed = true;
  const result = await actions.resolve(request.requestId, "approve");
  expect(result.state).toBe("failed");
  expect(result.result?.deletions?.map((d) => d.status)).toEqual([
    "failed",
    "failed",
    "failed",
    "failed",
    "failed",
    "deleted",
    "deleted",
  ]);
  expect(writes.sort()).toEqual(["leaf/lost", "leaf/ok", "self/busy", "self/ok"]);
  const body = await mail();
  expect(body).toContain("Merge in progress");
  expect(body).toContain("The machine did not carry it out");
  expect(body).toContain("Not a worker");
  expect(body).toContain("(self/ok): deleted");
});

for (const scenario of ["disconnect", "handover", "reconnect"]) {
  test(`${scenario} cannot authorize an unverified remote or prevent a local deletion`, async () => {
    const { create, actions, writes, mail, state } = await setup();
    state.offline = scenario === "reconnect";
    const request = await create(remote("one"), local("ok"));
    state.offline = scenario === "disconnect";
    state.leaf = scenario === "handover";
    expect((await actions.list({ pendingOnly: true }))[0]).not.toHaveProperty(
      "approvalUnavailable",
    );
    expect(await actions.resolve(request.requestId, "approve")).toMatchObject({ state: "failed" });
    expect(writes).toEqual(["self/ok"]);
    expect(await mail()).toContain("(leaf/one): failed — Machine unavailable.");
  });
}

test("invalid batches never create a request and the maximum batch still fits one mail", async () => {
  const { create, actions, mail } = await setup();
  const targets = Array.from({ length: 64 }, (_, i) => local("long" + i + "界".repeat(180)));
  for (const input of [
    [],
    [local("a")],
    [local("a"), local("a")],
    [local("a"), {}],
    [...targets, local("extra")],
  ])
    await expect(create(...input)).rejects.toThrow();
  expect(await actions.list()).toEqual([]);
  const request = await create(...targets);
  await actions.resolve(request.requestId, "approve");
  const body = await mail();
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(AGENT_MAIL_MAX_BODY_BYTES);
  expect(body).toContain("#64: failed");
});

test("a warning that appeared after the review stops only that deletion", async () => {
  const { create, actions, writes, mail, state } = await setup();
  const request = await create(
    local("dirty"),
    local("pr"),
    remote("started"),
    local("unreadable"),
    local("ok"),
  );
  expect(request.targets.map((t) => t.deletion?.uncommitted)).toEqual([
    false,
    false,
    true,
    false,
    false,
  ]);
  state.dirty.add("dirty");
  state.pr.add("pr");
  state.started.add("started");
  state.unreadable.add("unreadable");
  const result = await actions.resolve(request.requestId, "approve");
  expect(result.state).toBe("failed");
  expect(result.result?.deletions?.map((d) => d.status)).toEqual([
    "failed",
    "failed",
    "failed",
    "failed",
    "deleted",
  ]);
  expect(writes).toEqual(["self/ok"]);
  const body = await mail();
  expect(body).toContain("uncommitted changes the review did not show");
  expect(body).toContain("open pull request the review did not show");
  expect(body).toContain("started running after the review");
  expect(body).toContain("Could not recheck its uncommitted changes");
});

/** What is saved of the one request, once `ready` accepts it. */
async function saved(
  h: Awaited<ReturnType<typeof setup>>,
  requestId: string,
  ready: (request: NodeActionRequest) => boolean,
): Promise<NodeActionRequest> {
  let last: NodeActionRequest | undefined;
  for (let i = 0; i < 2_000; i += 1) {
    last = (
      (await h.world.storage.nodes.loadNodeActionRequests()) as NodeActionRequest[] | null
    )?.find((entry) => entry.requestId === requestId);
    if (last && ready(last)) return last;
    await Bun.sleep(5);
  }
  throw new Error(`Never reached: ${JSON.stringify(last)}`);
}
const rowsOf = (request: NodeActionRequest) =>
  request.result?.deletions?.map(({ status, waiting }) => waiting ?? status);
/** Sent, and not answered yet. */
const SENT = { sent: true };
/** The command node starts on a request as an earlier run or version saved it. */
async function startOn(
  h: Awaited<ReturnType<typeof setup>>,
  requestId: string,
  deletions?: DeletionResult[],
) {
  h.instance.dispose();
  const requests = (await h.world.storage.nodes.loadNodeActionRequests()) as NodeActionRequest[];
  await h.world.storage.nodes.saveNodeActionRequests(
    requests.map((request) =>
      request.requestId === requestId
        ? {
            ...request,
            state: "approved",
            ...(deletions
              ? { result: { code: "in-progress", message: "Deleting environments.", deletions } }
              : {}),
          }
        : request,
    ),
  );
  const next = h.restart();
  await next.actions.resumeInterrupted();
  return next;
}
const noMail = async (h: Awaited<ReturnType<typeof setup>>) => {
  const { coordinatorEnvironmentId, coordinatorTabId } = h.requestedBy;
  const box = await h.world.storage.getAgentMailMailbox(coordinatorEnvironmentId, coordinatorTabId);
  expect(box.messages).toHaveLength(0);
};

test("a deletion that outlasts its answer is followed by reading, beside the finished ones", async () => {
  const h = await setup();
  const ids = ["slow-well", "slow-bad", "slow-away"];
  const request = await h.create(...ids.map(remote), local("ok"), remote("ok"));
  // The caller that can follow gets the request back while it runs.
  const running = await h.actions.resolve(request.requestId, "approve", {}, { detachAfterMs: 0 });
  expect(running.state).toBe("approved");
  const worktree = { deleting: true, step: "worktree" };
  const waiting = await saved(h, request.requestId, (r) =>
    Bun.deepEquals(rowsOf(r), [worktree, worktree, worktree, "deleted", "deleted"]),
  );
  expect(waiting.state).toBe("approved");
  await noMail(h);
  // The request tells the user now, not the machine's own notice.
  expect(h.outcomes.list()).toEqual([]);

  h.state.silent.add("slow-away");
  h.state.records.set("slow-well", deleting("records"));
  h.state.records.set("slow-bad", deleting("worktree", { deletionError: "Disk is read-only" }));
  await saved(h, request.requestId, (r) =>
    Bun.deepEquals(rowsOf(r), [
      { deleting: true, step: "records" },
      "failed",
      { ...worktree, unreachable: true },
      "deleted",
      "deleted",
    ]),
  );
  // The machine is back, and had finished meanwhile.
  h.state.gone.add("slow-away").add("slow-well");
  h.state.silent.clear();
  const ended = await saved(h, request.requestId, (r) => r.state !== "approved");
  expect(ended.state).toBe("failed");
  expect(rowsOf(ended)).toEqual(["deleted", "failed", "deleted", "deleted", "deleted"]);
  expect(ended.result?.deletions?.[1]?.reason).toBe("Disk is read-only");
  expect(h.writes.sort()).toEqual([
    "leaf/ok",
    "leaf/slow-away",
    "leaf/slow-bad",
    "leaf/slow-well",
    "self/ok",
  ]);
  expect(await h.mail()).toContain("(leaf/slow-bad): failed — Disk is read-only");
});

test("the wait is longer than the deleting machine's own limits together", () => {
  const limits = Object.values(ENVIRONMENT_DELETION_STEP_DEADLINES_MS);
  expect(DELETION_FOLLOW_TIMING.limitMs).toBeGreaterThan(limits.reduce((sum, ms) => sum + ms, 0));
});

test("slow deletions on one machine hold up no other machine", async () => {
  const h = await setup();
  const slow = ["slow-1", "slow-2", "slow-3", "slow-4", "slow-5"];
  const request = await h.create(...slow.map(remote), local("ok"));
  await h.actions.resolve(request.requestId, "approve", {}, { detachAfterMs: 0 });
  await saved(h, request.requestId, (r) => rowsOf(r)?.at(-1) === "deleted");
  // Its own machine keeps deleting at most four at once.
  expect(h.writes.filter((write) => write.startsWith("leaf/"))).toHaveLength(4);
  for (const id of slow) h.state.gone.add(id);
});

test("a machine that stays away until the limit leaves the outcome unknown and says why", async () => {
  const h = await setup({ ...QUICK, limitMs: 60 });
  const request = await h.create(remote("slow"), local("ok"));
  const approving = h.actions.resolve(request.requestId, "approve");
  await saved(h, request.requestId, (r) => !!r.result?.deletions?.[0]?.waiting);
  h.state.silent.add("slow");
  expect(await approving).toMatchObject({
    state: "outcome-unknown",
    result: {
      deletions: [
        {
          status: "outcome-unknown",
          reason: expect.stringMatching(/could not be reached.*unknown/),
        },
        { status: "deleted" },
      ],
    },
  });
  expect(h.writes.sort()).toEqual(["leaf/slow", "self/ok"]);
  expect(await h.mail()).toContain("could not be reached");
});

for (const kind of ["batch", "single"] as const) {
  for (const end of ["gone", "failed"] as const) {
    test(`a ${kind} deletion a restart interrupted gets its real outcome (${end}) and one mail`, async () => {
      const h = await setup();
      const request = await (kind === "batch"
        ? h.create(remote("slow"), local("ok"))
        : single(h, remote("slow")));
      await h.actions.resolve(request.requestId, "approve", {}, { detachAfterMs: 0 });
      const isWaiting = (r: NodeActionRequest) =>
        r.result?.deletions?.[0]?.waiting?.deleting === true &&
        (kind === "single" || r.result.deletions[1]?.status === "deleted");
      await saved(h, request.requestId, isWaiting);
      const next = h.restart();
      // Stopping settled nothing and told nobody.
      expect((await next.actions.get(request.requestId))?.state).toBe("approved");
      await noMail(h);
      const resumed = next.actions.resumeInterrupted();
      await resumed;
      if (end === "gone") h.state.gone.add("slow");
      else h.state.records.set("slow", deleting("worktree", { deletionError: "Disk is full" }));
      const ended = await saved(h, request.requestId, (r) => r.state !== "approved");
      expect(ended.state).toBe(end === "gone" ? "executed" : "failed");
      expect(h.writes.filter((write) => write === "leaf/slow")).toHaveLength(1);
      const body = await h.mail();
      expect(body).toContain(end === "gone" ? "eleted" : "Disk is full");
      // A later start finds nothing to do.
      await h.restart().actions.resumeInterrupted();
      await h.mail();
    });
  }
}

test("a retry waits for its own deletion, not for the failure before it", async () => {
  const h = await setup({ ...QUICK, notStartedMs: 20_000 });
  const old = { deletionRequestedAt: "2026-12-31T00:00:00.000Z", deletionError: "Old failure" };
  h.state.records.set("queued", deleting("worktree", old));
  const request = await single(h, remote("queued"));
  await h.actions.resolve(request.requestId, "approve", {}, { detachAfterMs: 0 });
  // No answer came, and the machine has not begun: nothing says so yet.
  await saved(h, request.requestId, (r) => Bun.deepEquals(rowsOf(r), [{}]));
  h.state.records.set("queued", deleting("container"));
  await saved(h, request.requestId, (r) =>
    Bun.deepEquals(rowsOf(r), [{ deleting: true, step: "container" }]),
  );
  h.state.gone.add("queued");
  expect(
    (await saved(h, request.requestId, (r) => r.state !== "approved")).result?.message,
  ).toContain("Deleted “worker-queued”");
});

test("a lost reply for a deletion the machine never began is not carried out, and not sent again", async () => {
  const { create, actions, writes, mail } = await setup();
  const request = await create(remote("thrown"), local("ok"));
  const result = await actions.resolve(request.requestId, "approve");
  expect(result.state).toBe("failed");
  expect(result.result?.deletions?.map((d) => d.status)).toEqual(["failed", "deleted"]);
  expect(writes.sort()).toEqual(["leaf/thrown", "self/ok"]);
  expect(await mail()).toContain("(leaf/thrown): failed — The machine did not carry it out");
});

test("line breaks in an ID are refused and in a name cannot add mail rows", async () => {
  const { create, actions, mail } = await setup();
  for (const id of ["evil\n#2: deleted", "evil\u2028#2: deleted", "evil\r"])
    await expect(create(local(id), local("ok"))).rejects.toThrow("needs a nodeId");
  expect(await actions.list()).toEqual([]);
  const request = await create(local("multiline"), local("ok"));
  await actions.resolve(request.requestId, "approve");
  const rows = (await mail()).split(/\n|\u2028|\u2029/);
  expect(rows.filter((line) => /^#\d+/.test(line))).toHaveLength(2);
  expect(rows.some((line) => line.startsWith("#9"))).toBe(false);
});

test("a retried batch returns its first request, never a second approval", async () => {
  const { keyed, actions, state } = await setup();
  const [a, b] = await Promise.all([
    keyed("key-1", local("one"), remote("one")),
    keyed("key-1", local("one"), remote("one")),
  ]);
  expect(b.requestId).toBe(a.requestId);
  // A warning that changed since does not turn a retry into a new request.
  state.dirty.add("one");
  expect((await keyed("key-1", local("one"), remote("one"))).requestId).toBe("key-1");
  // Without a key, an identical pending batch is the same request.
  const unkeyed = await keyed(undefined, local("two"), remote("two"));
  expect((await keyed(undefined, local("two"), remote("two"))).requestId).toBe(unkeyed.requestId);
  await expect(keyed("key-1", local("one"), remote("two"))).rejects.toThrow("different payload");
  expect(await actions.list({ pendingOnly: true })).toHaveLength(2);
  await actions.resolve("key-1", "reject");
  expect(await keyed("key-1", local("one"), remote("one"))).toMatchObject({
    requestId: "key-1",
    state: "rejected",
  });
  expect(await actions.list({ pendingOnly: true })).toHaveLength(1);
});

test("a restart asks about the write in flight, sends none of the rest, and mails once", async () => {
  const h = await setup();
  let release = () => {};
  h.state.hold = new Promise<void>((resolve) => (release = resolve));
  const request = await h.create(
    local("ok"),
    ...["held", "held", "held", "held"].map((id, i) => local(id + i)),
    local("never"),
  );
  const approving = h.actions.resolve(request.requestId, "approve");
  await saved(h, request.requestId, (r) =>
    Bun.deepEquals(rowsOf(r), ["deleted", SENT, SENT, SENT, SENT, "not-attempted"]),
  );
  const writes = [...h.writes];
  const next = h.restart();
  // The machine finished three of them while the command node was away.
  for (const i of [0, 1, 2]) h.state.gone.add("held" + i);
  await next.actions.resumeInterrupted();
  const ended = await saved(h, request.requestId, (r) => r.state !== "approved");
  expect(rowsOf(ended)).toEqual([
    "deleted",
    "deleted",
    "deleted",
    "deleted",
    "failed",
    "not-attempted",
  ]);
  expect(h.writes).toEqual(writes);
  expect(await h.mail()).toContain("The backend restarted first. Nothing was deleted.");
  release();
  await approving;
});

test("a batch whose sent deletions all succeeded still failed when a restart left one unsent", async () => {
  const h = await setup();
  const held = Promise.withResolvers<void>();
  h.state.hold = held.promise;
  const ids = ["held0", "held1", "held2", "held3"];
  const request = await h.create(...ids.map(local), local("never"));
  const approving = h.actions.resolve(request.requestId, "approve");
  await saved(h, request.requestId, (r) =>
    Bun.deepEquals(rowsOf(r), [SENT, SENT, SENT, SENT, "not-attempted"]),
  );
  const next = h.restart();
  for (const id of ids) h.state.gone.add(id);
  await next.actions.resumeInterrupted();
  const ended = await saved(h, request.requestId, (r) => r.state !== "approved");
  expect(ended.state).toBe("failed");
  expect(rowsOf(ended)).toEqual(["deleted", "deleted", "deleted", "deleted", "not-attempted"]);
  expect(h.writes).not.toContain("self/never");
  const body = await h.mail();
  expect(body).toContain("Deleted 4 of 5 environments.");
  expect(body).toContain("(self/never): not-attempted");
  // The run that was stopped learns its end late, and tells nobody.
  held.resolve();
  expect((await approving).state).toBe("approved");
  await h.mail();
});

test("a restart does not reopen an outcome that had already stayed unknown", async () => {
  const h = await setup();
  const request = await h.create(remote("slow-1"), remote("slow-2"));
  // Someone else removed the first one since.
  h.state.gone.add("slow-1").add("slow-2");
  const unknown = {
    status: "outcome-unknown",
    reason: "The machine could not be reached.",
  } as const;
  await startOn(h, request.requestId, [
    { ...remote("slow-1"), ...unknown, ended: true },
    { ...remote("slow-2"), ...unknown, waiting: { deleting: true }, earlier: null },
  ]);
  const ended = await saved(h, request.requestId, (r) => r.state !== "approved");
  expect(ended.state).toBe("outcome-unknown");
  expect(rowsOf(ended)).toEqual(["outcome-unknown", "deleted"]);
  expect(h.writes).toEqual([]);
  await h.mail();
});

test("when only unknown outcomes are left, the next start reports them as unknown", async () => {
  const h = await setup();
  const request = await h.create(remote("slow"), local("ok"));
  await startOn(h, request.requestId, [
    { ...remote("slow"), status: "outcome-unknown", reason: "Not reached.", ended: true },
    { ...local("ok"), status: "deleted" },
  ]);
  const ended = await saved(h, request.requestId, (r) => r.state !== "approved");
  expect(ended.state).toBe("outcome-unknown");
  expect(await h.mail()).toContain("Not reached.");
});

test("a restart keeps the limit the deletion started with", async () => {
  const h = await setup();
  const request = await h.create(remote("slow"), local("ok"));
  h.state.silent.add("slow");
  const row = {
    ...remote("slow"),
    status: "outcome-unknown",
    waiting: { deleting: true, unreachable: true },
  } as const;
  const started = Date.now();
  await startOn(h, request.requestId, [
    { ...row, followUntil: started - 1 },
    { ...local("ok"), status: "deleted" },
  ]);
  const ended = await saved(h, request.requestId, (r) => r.state !== "approved");
  // Well before a new limit would have ended it.
  expect(Date.now() - started).toBeLessThan(QUICK.limitMs);
  expect(ended.result?.deletions?.[0]).toMatchObject({
    status: "outcome-unknown",
    reason: expect.stringContaining("could not be reached"),
    ended: true,
  });
});

test("a limit is saved with the deletion, and for a row an older version left without one", async () => {
  const h = await setup();
  const request = await h.create(remote("slow"), local("ok"));
  await h.actions.resolve(request.requestId, "approve", {}, { detachAfterMs: 0 });
  const limitOf = (r: NodeActionRequest) => r.result?.deletions?.[0]?.followUntil;
  const first = limitOf(
    await saved(h, request.requestId, (r) => !!r.result?.deletions?.[0]?.waiting?.deleting),
  );
  expect(first).toBeNumber();
  await startOn(h, request.requestId);
  await saved(h, request.requestId, (r) => limitOf(r) === first);
  const other = await setup();
  const legacy = await other.create(remote("slow"), local("ok"));
  other.state.records.set("slow", deleting("worktree"));
  await startOn(other, legacy.requestId, [
    { ...remote("slow"), status: "outcome-unknown" },
    { ...local("ok"), status: "deleted" },
  ]);
  await saved(other, legacy.requestId, (r) => typeof limitOf(r) === "number");
});

test("a deletion an older version sent is asked about, and an old failure is not its result", async () => {
  const h = await setup({ ...QUICK, notStartedMs: 20_000 });
  const request = await single(h, remote("queued"));
  h.state.records.set("queued", {
    lifecycleOperation: "merging",
    deletionRequestedAt: "2026-12-31T00:00:00.000Z",
    deletionError: "Old failure",
  });
  // That version saved no progress at all.
  await startOn(h, request.requestId);
  await saved(h, request.requestId, (r) => Bun.deepEquals(rowsOf(r), [{}]));
  h.state.records.set("queued", deleting("container"));
  await saved(h, request.requestId, (r) =>
    Bun.deepEquals(rowsOf(r), [{ deleting: true, step: "container" }]),
  );
  h.state.gone.add("queued");
  const ended = await saved(h, request.requestId, (r) => r.state !== "approved");
  expect(ended.state).toBe("executed");
  expect(h.writes).toEqual([]);
  await h.mail();
});

test("a node that stops during the checks sends nothing and tells nobody", async () => {
  for (const kind of ["batch", "single"] as const) {
    const h = await setup();
    const request = await (kind === "batch"
      ? h.create(local("one"), remote("one"))
      : single(h, remote("one")));
    const check = Promise.withResolvers<void>();
    h.state.check = check.promise;
    const approving = h.actions.resolve(request.requestId, "approve");
    await saved(h, request.requestId, (r) => rowsOf(r)?.[0] === "not-attempted");
    h.instance.dispose();
    check.resolve();
    expect((await approving).state).toBe("approved");
    expect(h.writes).toEqual([]);
    await noMail(h);
    // The next start knows that nothing was sent.
    await h.restart().actions.resumeInterrupted();
    const ended = await saved(h, request.requestId, (r) => r.state !== "approved");
    expect(ended.state).toBe("failed");
    expect(await h.mail()).toContain("The backend restarted first. Nothing was deleted.");
    expect(h.writes).toEqual([]);
  }
});

test("a deletion on this machine reports its step while the command runs", async () => {
  const h = await setup();
  const held = Promise.withResolvers<void>();
  h.state.hold = held.promise;
  const request = await single(h, local("held"));
  const approving = h.actions.resolve(request.requestId, "approve");
  await saved(h, request.requestId, (r) => Bun.deepEquals(rowsOf(r), [SENT]));
  h.state.records.set("held", deleting("container"));
  await saved(h, request.requestId, (r) =>
    Bun.deepEquals(rowsOf(r), [{ deleting: true, step: "container" }]),
  );
  held.resolve();
  expect(await approving).toMatchObject({ state: "executed", result: { code: "deleted" } });
  expect(h.writes).toEqual(["self/held"]);
});

test("a single request for several machines waits for none of them, and keeps each result", async () => {
  const h = await setup();
  const request = await h.instance.createActionRequest({
    kind: "delete-environment",
    targets: [
      { ...remote("slow"), nodeName: "Build box", environmentName: "worker-slow" },
      { ...local("ok"), nodeName: "Desk", environmentName: "worker-ok" },
    ],
    requestedBy: h.requestedBy,
  });
  await h.actions.resolve(request.requestId, "approve", {}, { detachAfterMs: 0 });
  await saved(h, request.requestId, (r) =>
    Bun.deepEquals(rowsOf(r), [{ deleting: true, step: "worktree" }, "deleted"]),
  );
  h.state.records.set("slow", deleting("worktree", { deletionError: "Disk is full" }));
  const ended = await saved(h, request.requestId, (r) => r.state !== "approved");
  expect(ended.state).toBe("failed");
  expect(rowsOf(ended)).toEqual(["failed", "deleted"]);
  expect(ended.result?.message).toContain("Already deleted “worker-ok” on Desk.");
  expect(ended.result?.message).toContain("Disk is full");
  await h.mail();
});

test("a machine deletes four at once for all requests, and one out of reach holds no turn", async () => {
  const h = await setup();
  const ids = ["slow-1", "slow-2", "slow-3", "slow-4", "slow-5"];
  const requests: NodeActionRequest[] = [];
  for (const id of ids) requests.push(await single(h, remote(id)));
  for (const { requestId } of requests.slice(0, 4)) {
    await h.actions.resolve(requestId, "approve", {}, { detachAfterMs: 0 });
    await saved(h, requestId, (r) => !!r.result?.deletions?.[0]?.waiting?.deleting);
  }
  const last = requests[4]!.requestId;
  await h.actions.resolve(last, "approve", {}, { detachAfterMs: 0 });
  await saved(h, last, (r) => rowsOf(r)?.[0] === "not-attempted");
  expect(h.writes).toHaveLength(4);
  h.state.silent.add("slow-1");
  await saved(h, last, (r) => !!r.result?.deletions?.[0]?.waiting?.deleting);
  expect(h.writes.at(-1)).toBe("leaf/slow-5");
});

const single = (h: Awaited<ReturnType<typeof setup>>, target: object, requestId?: string) =>
  h.instance.createActionRequest({
    kind: "delete-environment",
    ...(requestId ? { requestId } : {}),
    targets: [{ nodeName: "this node", environmentName: "asked", ...target }],
    requestedBy: h.requestedBy,
  });

test("a single request carries the project, machine and warnings a batch shows", async () => {
  const h = await setup();
  expect((await single(h, local("one"))).targets).toMatchObject([
    {
      nodeName: "Desk",
      environmentName: "worker-one",
      projectName: expect.any(String),
      deletion: { running: true, uncommitted: false, openPr: false },
    },
  ]);
  expect((await single(h, remote("one"))).targets).toMatchObject([
    {
      nodeName: "Build box",
      projectName: "Site",
      deletion: { running: false, uncommitted: true, openPr: true },
    },
  ]);
  // One the owner cannot read keeps its names, and its status stays unknown.
  h.state.offline = true;
  const [unread] = (await single(h, remote("one"))).targets;
  expect(unread).toMatchObject({
    nodeName: "this node",
    projectName: "Site",
    environmentName: "asked",
  });
  expect(unread).not.toHaveProperty("deletion");
  expect(h.writes).toEqual([]);
});

test("a retried single request is the first one, although its warnings changed", async () => {
  const h = await setup();
  await single(h, local("one"), "key");
  h.state.dirty.add("one");
  expect((await single(h, local("one"), "key")).targets[0]?.deletion?.uncommitted).toBe(false);
  expect(await h.actions.list({ pendingOnly: true })).toHaveLength(1);
});

test("a single deletion is refused for a warning the review did not show", async () => {
  const h = await setup();
  const dirty = await single(h, local("dirty"));
  const clean = await single(h, local("clean"));
  h.state.dirty.add("dirty");
  expect(await h.actions.resolve(dirty.requestId, "approve")).toMatchObject({
    state: "failed",
    result: { message: expect.stringContaining("uncommitted changes the review did not show") },
  });
  expect(await h.actions.resolve(clean.requestId, "approve")).toMatchObject({ state: "executed" });
  expect(h.writes).toEqual(["self/clean"]);
});

test("a single deletion is refused once its environment was renamed", async () => {
  const h = await setup();
  const requests = [await single(h, local("one")), await single(h, remote("one"))];
  h.state.renamed.add("one");
  for (const { requestId } of requests)
    expect(await h.actions.resolve(requestId, "approve")).toMatchObject({
      state: "failed",
      result: { message: expect.stringContaining("changed since the request") },
    });
  expect(h.writes).toEqual([]);
});

test("two requests for one environment delete it once, and both are settled", async () => {
  const h = await setup();
  const first = await single(h, local("shared"));
  const second = await single(h, local("shared"));
  const batch = await h.create(local("shared"), local("other"));
  expect(await h.actions.resolve(first.requestId, "approve")).toMatchObject({ state: "executed" });
  h.state.gone.add("shared");
  expect(await h.actions.resolve(second.requestId, "approve")).toMatchObject({
    state: "stale",
    result: { message: "“worker-shared” on Desk had already been deleted." },
  });
  const settled = await h.actions.resolve(batch.requestId, "approve");
  expect(settled.result?.deletions).toMatchObject([
    { status: "failed", reason: "It no longer exists." },
    { status: "deleted" },
  ]);
  expect(h.writes).toEqual(["self/shared", "self/other"]);
});

test("each deletion marks the asking coordinator's watch, unless it failed", async () => {
  // "slow" runs into the limit. "lost" must fail on its first answer, not race that limit.
  const h = await setup({ ...QUICK, limitMs: 60, notStartedMs: 0 });
  const { coordinators } = h.world.storage;
  const main = await h.world.main();
  const watch = (environmentId: string, nodeId?: string) =>
    coordinators.saveCoordinatorWorkflowAssociation({
      id: `watch-${nodeId ?? "self"}-${environmentId}`,
      projectId: h.world.projectId,
      coordinatorId: h.world.coordinatorId,
      conversationId: main.conversationId!,
      kind: "environment",
      resourceId: environmentId,
      ...(nodeId ? { nodeId } : {}),
      requestId: `launch-${nodeId ?? "self"}-${environmentId}`,
      createdAt: new Date().toISOString(),
    });
  await watch("batch");
  await watch("batch", "leaf");
  await watch("busy");
  await watch("slow", "leaf");
  await watch("lost", "leaf");
  await watch("single");
  await watch("lone", "leaf");
  await watch("untouched");
  const batch = await h.create(
    local("batch"),
    remote("batch"),
    local("busy"),
    remote("slow"),
    remote("lost"),
  );
  await h.actions.resolve(batch.requestId, "approve");
  for (const target of [local("single"), remote("lone")]) {
    const { requestId } = await single(h, target);
    await h.actions.resolve(requestId, "approve");
  }
  const marked = (await coordinators.listAllCoordinatorWorkflowAssociations())
    .filter((item) => item.workerOutcome?.deletionRequestedAt)
    .map((item) => item.id)
    .sort();
  // "slow" may have been deleted; "busy" was not, and "lost" never began.
  expect(marked).toEqual([
    "watch-leaf-batch",
    "watch-leaf-lone",
    "watch-leaf-slow",
    "watch-self-batch",
    "watch-self-single",
  ]);
});
