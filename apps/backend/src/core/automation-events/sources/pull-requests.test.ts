import { afterEach, describe, expect, test } from "bun:test";
import type { FailedCheckReport } from "../../git/index.js";
import { PullRequestsSource } from "./pull-requests.js";
import {
  ended,
  environment,
  Machine,
  PR_URL,
  session,
  types,
  useLedgers,
} from "./sources-test-support.js";

const ledgers = useLedgers();
afterEach(() => ledgers.cleanup());

async function start() {
  const machine = new Machine();
  machine.environments = [environment("e1")];
  machine.sessions = [session("e1", "opener", ended("r2")), session("e1", "idle")];
  const source = new PullRequestsSource(machine.host);
  const followed = await ledgers.follow(source);
  await followed.sweep();
  return { machine, source, ...followed };
}

describe("pull request events", () => {
  test("follow one pull request from opening to merging, each once", async () => {
    const { machine, sweep } = await start();
    machine.pullRequest("e1", { pending: 5 });
    const [opened] = await sweep();
    expect(opened).toMatchObject({
      type: "pr.opened",
      facts: { pullRequest: PR_URL, environment: "e1", project: "p1" },
      summary: "acme/widgets#12 is open",
    });
    expect(await sweep()).toEqual([]);

    machine.pullRequest("e1", { failed: 1 });
    expect(types(await sweep())).toEqual(["pr.checks-failed"]);
    machine.pullRequest("e1", { failed: 2 });
    expect(await sweep()).toEqual([]);

    // A new commit that fails again is a new failure.
    machine.pullRequest("e1", { head: "sha2", pending: 5 });
    expect(await sweep()).toEqual([]);
    machine.pullRequest("e1", { head: "sha2", failed: 1 });
    expect(types(await sweep())).toEqual(["pr.checks-failed"]);

    machine.pullRequest("e1", { head: "sha3", conflicts: true });
    expect(types(await sweep())).toEqual(["pr.conflicts"]);
    machine.pullRequest("e1", { head: "sha4", ready: true });
    expect(types(await sweep())).toEqual(["pr.ready"]);
    machine.pullRequest("e1", { head: "sha4", state: "merged" });
    expect(types(await sweep())).toEqual(["pr.merged"]);
    expect(await sweep()).toEqual([]);
  });

  test("a restart, before GitHub has answered again, repeats nothing", async () => {
    const { machine, sweep } = await start();
    machine.pullRequest("e1", { failed: 1 });
    await sweep();
    machine.monitor.clear();
    machine.health.clear();
    expect(await sweep()).toEqual([]);
    machine.pullRequest("e1", { failed: 1 });
    expect(await sweep()).toEqual([]);
  });

  test("what was only read before a restart is remembered, not taken as so", async () => {
    const { machine, sweep, read } = await start();
    const now = async () => {
      const [item] = (await read()).readings;
      return item!.events.map((event) => [event.type, event.key, event.kept ?? false]);
    };
    machine.pullRequest("e1", { ready: true });
    await sweep();
    machine.monitor.clear();
    machine.health.clear();
    expect(await now()).toEqual([
      ["pr.opened", "open", true],
      ["pr.ready", "ready:sha1", true],
    ]);
    await sweep();
    machine.pullRequest("e1", { ready: true });
    expect((await now())[1]).toEqual(["pr.ready", "ready:sha1", false]);
    // The saved record alone still says that it conflicts.
    machine.pullRequest("e1", { conflicts: true });
    expect(types(await sweep())).toEqual(["pr.conflicts"]);
    machine.monitor.clear();
    machine.health.clear();
    expect((await now())[1]).toEqual(["pr.conflicts", "conflicts:sha1", true]);
  });

  test("a problem somebody took on is remembered, not taken as open", async () => {
    const { machine, sweep, read } = await start();
    machine.pullRequest("e1", { failed: 1 });
    await sweep();
    machine.environments[0]!.prRecheckAfterAgentCompletionArmedAt = "2026-12-23T09:00:00.000Z";
    expect((await read()).readings[0]!.events.at(-1)).toMatchObject({
      type: "pr.checks-failed",
      kept: true,
    });
  });

  test("closing and reopening are events of their own", async () => {
    const { machine, sweep } = await start();
    machine.pullRequest("e1", { pending: 5 });
    await sweep();
    machine.pullRequest("e1", { state: "closed" });
    expect(types(await sweep())).toEqual(["pr.closed"]);
    machine.pullRequest("e1", { pending: 5 });
    expect(types(await sweep())).toEqual(["pr.opened"]);
  });

  test("problems wait while a build pipeline or a Resolve tab works on them", async () => {
    const { machine, sweep } = await start();
    machine.builds = [
      {
        id: "b1",
        projectId: "p1",
        environmentId: "e1",
        phase: "reviewing",
        working: true,
        cancelled: false,
        attempt: "0:1",
      },
    ];
    machine.pullRequest("e1", { failed: 1 });
    expect(types(await sweep())).toEqual(["pr.opened"]);
    machine.builds[0]!.working = false;
    machine.environments[0]!.prRecheckAfterAgentCompletionArmedAt = "2026-12-23T09:00:00.000Z";
    expect(await sweep()).toEqual([]);
    delete machine.environments[0]!.prRecheckAfterAgentCompletionArmedAt;
    expect(types(await sweep())).toEqual(["pr.checks-failed"]);
    // Work that starts and ends without a new commit does not repeat it.
    machine.builds[0]!.working = true;
    await sweep();
    machine.builds[0]!.working = false;
    expect(await sweep()).toEqual([]);
  });

  test("says when it cannot be checked", async () => {
    const { machine, read } = await start();
    machine.pullRequest("e1", { errors: 1 });
    expect((await read()).readings[0]!.unreadable).toBeUndefined();
    machine.pullRequest("e1", { errors: 2, confirmed: false });
    expect((await read()).readings[0]!.unreadable).toContain("GitHub could not be read");
    machine.environments[0]!.environmentType = "containerized";
    machine.environments[0]!.status = "stopped";
    expect((await read()).readings[0]!.unreadable).toContain("stopped");
    // How it ended is saved, so a stopped environment does not hide it.
    machine.pullRequest("e1", { state: "merged" });
    expect((await read()).readings[0]!.unreadable).toBeUndefined();
  });

  test("two environments on one pull request are one subject", async () => {
    const { machine, sweep } = await start();
    machine.environments.push(environment("e2", { createdAt: "2026-12-02T00:00:00.000Z" }));
    machine.pullRequest("e1", { pending: 5 });
    machine.pullRequest("e2", { pending: 5 });
    expect(types(await sweep())).toEqual(["pr.opened"]);
  });
});

describe("a pull request linked in two projects", () => {
  test("is followed for each, with that project's own opener", async () => {
    const { machine, source, sweep, ledger } = await start();
    machine.projects.push({ id: "p2", name: "Gadgets" } as (typeof machine.projects)[number]);
    machine.environments.push(
      environment("e2", { projectId: "p2", createdAt: "2026-12-02T00:00:00.000Z" }),
    );
    machine.sessions.push(session("e2", "theirs", ended("r9")));
    machine.pullRequest("e1", { pending: 5 });
    machine.pullRequest("e2", { pending: 5 });
    const events = await sweep();
    expect(events.map((event) => event.facts.project).sort()).toEqual(["p1", "p2"]);
    const tabs = await Promise.all(
      events.map((event) => source.resolveTarget(event, "opener", ledger.memoryOf(event.subject))),
    );
    expect(tabs.map((tab) => tab?.tabId).sort()).toEqual(["opener", "theirs"]);
    // Work on it in one project holds its problems back in both.
    machine.environments[1]!.prRecheckAfterAgentCompletionArmedAt = "2026-12-23T09:00:00.000Z";
    machine.pullRequest("e1", { failed: 1 });
    machine.pullRequest("e2", { failed: 1 });
    expect(await sweep()).toEqual([]);
    expect(await source.choices("pullRequest", {})).toHaveLength(1);
  });

  test("another project's is as good as absent", async () => {
    const { machine, source } = await start();
    machine.pullRequest("e1", {});
    expect(await source.exists("pullRequest", PR_URL, { projectId: "p1" })).toBe(true);
    expect(await source.exists("pullRequest", PR_URL, { projectId: "p2" })).toBe(false);
    for (const [field, value] of [
      ["environment", "e1"],
      ["project", "p1"],
    ] as const) {
      expect(await source.label(field, value, { projectId: "p1" })).toBeTruthy();
      expect(await source.label(field, value, { projectId: "p2" })).toBeNull();
      expect(await source.exists(field, value, { projectId: "p2" })).toBe(false);
    }
  });
});

describe("who opened it", () => {
  test("is the only tab that had worked when it appeared, also later", async () => {
    const { machine, source, sweep, ledger } = await start();
    machine.pullRequest("e1", { pending: 5 });
    const [event] = await sweep();
    machine.sessions[1] = session("e1", "idle", ended("r5"));
    await sweep();
    expect(await source.resolveTarget(event!, "opener", ledger.memoryOf(event!.subject))).toEqual({
      environmentId: "e1",
      tabId: "opener",
    });
  });

  test("is nobody when it could have been several", async () => {
    const { machine, source, sweep, ledger } = await start();
    machine.sessions[1] = session("e1", "idle", ended("r5"));
    machine.pullRequest("e1", { pending: 5 });
    const [event] = await sweep();
    const target = () => source.resolveTarget(event!, "opener", ledger.memoryOf(event!.subject));
    expect(await target()).toBeNull();
    // One of them closing its tab does not make it the other.
    machine.sessions.pop();
    await sweep();
    expect(await target()).toBeNull();
  });

  test("is what was recorded at detection, when there is a record", async () => {
    const { machine, source, sweep, ledger } = await start();
    machine.environments[0]!.prOpenedByTab = "older";
    machine.pullRequest("e1", { pending: 5 });
    const [event] = await sweep();
    expect(
      (await source.resolveTarget(event!, "opener", ledger.memoryOf(event!.subject)))?.tabId,
    ).toBe("older");
  });

  test("a build pipeline's worker is named by its own address", async () => {
    const { machine, source, sweep, ledger } = await start();
    machine.sessions = [session("e1", "x", { ...ended("r3"), logicalSessionKey: "build:b1:pr" })];
    machine.pullRequest("e1", { pending: 5 });
    const [event] = await sweep();
    expect(
      (await source.resolveTarget(event!, "opener", ledger.memoryOf(event!.subject)))?.tabId,
    ).toBe("pipeline-worker:build:b1:pr");
  });
});

describe("failed checks", () => {
  test("are read when they are delivered and never saved", async () => {
    const { machine, source, sweep, ledger } = await start();
    machine.pullRequest("e1", { failed: 1 });
    const event = (await sweep()).find((item) => item.type === "pr.checks-failed")!;
    expect(machine.gitHubReads).toBe(0);
    machine.reports = [
      {
        check: { name: "unit tests", conclusion: "failure" },
        actions: null,
        log: {
          jobId: 1,
          jobName: "unit",
          htmlUrl: "https://example.test/job",
          failedSteps: ["Run tests"],
          annotations: [],
          truncated: false,
          log: `${"noise\n".repeat(5_000)}Error: expected 1, got 2`,
        },
      } as unknown as FailedCheckReport,
    ];
    const details = await source.details(event, 4_000);
    expect(details!.title).toBe("Failed checks (1)");
    expect(details!.text).toContain("unit tests");
    expect(details!.text).toContain("Error: expected 1, got 2");
    expect(details!.text.length).toBeLessThanOrEqual(4_000);
    expect(JSON.stringify(ledger.since(0))).not.toContain("unit tests");
    expect(event.facts.commit).toBe("sha1");

    // Another commit by the time it is delivered: its checks are not the ones that failed.
    machine.detail = { ...machine.detail, headSha: "sha2" };
    const newer = await source.details(event, 4_000);
    expect(newer!.text).toContain("newer commit");
    expect(newer!.text).not.toContain("expected 1, got 2");
    const unknown = await source.details({ ...event, facts: { pullRequest: PR_URL } }, 4_000);
    expect(unknown!.text).toContain("not known");
  });

  test("other events have no outside text", async () => {
    const { machine, source, sweep } = await start();
    machine.pullRequest("e1", { conflicts: true });
    for (const event of await sweep()) expect(await source.details(event, 1_000)).toBeNull();
    expect(machine.gitHubReads).toBe(0);
  });
});

test("offers the open pull requests and knows which are linked", async () => {
  const { machine, source } = await start();
  machine.pullRequest("e1", {});
  expect(await source.choices("pullRequest", {})).toEqual([
    { value: PR_URL, label: "acme/widgets#12 · env e1" },
  ]);
  expect(await source.label("pullRequest", PR_URL)).toBe("acme/widgets#12");
  expect(await source.exists("pullRequest", PR_URL)).toBe(true);
  expect(await source.exists("pullRequest", `${PR_URL}3`)).toBe(false);
});
