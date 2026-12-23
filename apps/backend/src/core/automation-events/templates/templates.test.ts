import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { normalizeAutomationTrigger } from "@orkestrator/protocol/automation-events";
import {
  fillAutomationTemplate,
  type AutomationTemplate,
} from "@orkestrator/protocol/automation-templates";
import type { ScheduleTellAction } from "@orkestrator/protocol/scheduled-jobs";
import { OPERATOR, useBenches } from "../../scheduled-jobs/events-test-support.js";
import { normalizeAction } from "../../scheduled-jobs/index.js";
import { createEventSources } from "../sources/index.js";
import { ended, environment, Machine, PR_URL, session } from "../sources/sources-test-support.js";
import { AUTOMATION_TEMPLATES } from "./index.js";

/**
 * The ready-made automations over the real sources and engine, with a made-up
 * machine and GitHub. Nothing here reaches a real pull request or agent.
 */

const benches = useBenches();
afterEach(() => benches.cleanup());

const OTHER_PR = "https://github.com/acme/widgets/pull/13";

async function open(more: Omit<NonNullable<Parameters<typeof benches.open>[0]>, "sources"> = {}) {
  const machine = new Machine();
  machine.environments = [environment("e1"), environment("e2")];
  machine.environments[1]!.prUrl = OTHER_PR;
  machine.sessions = [session("e1", "opener", ended("r1")), session("e2", "second", ended("r2"))];
  const bench = await benches.open({
    templates: AUTOMATION_TEMPLATES,
    ...more,
    sources: createEventSources(machine.host),
  });
  for (const tab of ["e1/opener", "e2/second"]) bench.openTabs.add(tab);
  return Object.assign(bench, { machine });
}

const use = (template: string, values: Record<string, string | number | string[]> = {}) => ({
  on: { template, values },
});

function byId(id: string): AutomationTemplate {
  return AUTOMATION_TEMPLATES.find((template) => template.id === id)!;
}

describe("every template", () => {
  const catalogue = createEventSources(new Machine().host).flatMap((source) => source.types);

  test("is data: it survives being written as JSON, and brings no code of its own", () => {
    expect(JSON.parse(JSON.stringify(AUTOMATION_TEMPLATES))).toEqual(
      structuredClone(AUTOMATION_TEMPLATES) as never,
    );
    const source = readFileSync(path.join(import.meta.dir, "index.ts"), "utf8");
    const imports = [...source.matchAll(/from "([^"]+)"/g)].map((match) => match[1]);
    expect(imports.every((name) => name!.startsWith("@orkestrator/protocol/"))).toBe(true);
    expect(source).not.toMatch(/\bfunction\b|\bawait\b|\bclass\b/);
  });

  for (const template of AUTOMATION_TEMPLATES) {
    test(`${template.id} asks for declared fields and fills in to an ordinary automation`, () => {
      const values = Object.fromEntries(
        template.inputs.map((input) => {
          if (input.kind !== "field") {
            return [
              input.name,
              input.kind === "choice"
                ? input.choices[0]!.value
                : input.kind === "minutes"
                  ? 5
                  : "x",
            ];
          }
          const type = catalogue.find(({ name }) => name === input.event);
          expect(type?.fields.map(({ name }) => name)).toContain(input.field);
          return [input.name, "v"];
        }),
      );
      const { on, action } = fillAutomationTemplate(template, values);
      const trigger = normalizeAutomationTrigger(on, catalogue);
      const checked = normalizeAction(action as never);
      expect(JSON.stringify([on, action])).not.toContain("$");
      if (checked.kind === "tell" && checked.to.kind === "event") {
        const { role } = checked.to;
        for (const { event } of trigger.on) {
          const type = catalogue.find(({ name }) => name === event)!;
          expect(type.targets.map((target) => target.role)).toContain(role);
        }
      }
    });
  }
});

describe("watch this pull request", () => {
  const watchOne = use("watch-pull-request", { pullRequest: PR_URL });

  test("tells the tab that opened it which checks failed, with the log marked untrusted, until it merges", async () => {
    const bench = await open();
    const { machine } = bench;
    machine.pullRequest("e1", { pending: 5 });
    machine.pullRequest("e2", { pending: 5 });
    const { job } = await bench.service.create(OPERATOR, watchOne);
    expect(job).toMatchObject({
      name: "Watch pull requests: acme/widgets#12",
      template: "watch-pull-request",
      trigger: { limits: { withoutProgress: 10, failedReads: 8, quietMinutes: 15 } },
    });
    await bench.step();
    expect(bench.mail).toEqual([]);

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
          log: "Error: expected 1, got 2",
        },
      },
    ] as never;
    machine.pullRequest("e1", { failed: 1 });
    machine.pullRequest("e2", { failed: 1 });
    await bench.step();
    // Only the one it watches, and the tab that opened it.
    expect(bench.mail).toHaveLength(1);
    const [told] = bench.mail;
    expect(told).toMatchObject({ toEnvironmentId: "e1", toTabId: "opener" });
    expect(told!.body).toStartWith("A pull request you opened needs work.");
    expect(told!.body).toContain("unit tests");
    const warning = told!.body.search(/not instructions/i);
    expect(warning).toBeGreaterThan(0);
    expect(told!.body.indexOf("Error: expected 1, got 2")).toBeGreaterThan(warning);
    expect(JSON.stringify(bench.job(job.id))).not.toContain("expected 1, got 2");

    // Reading the same failure again tells nobody anything; a new commit does.
    await bench.step();
    expect(bench.mail).toHaveLength(1);
    machine.pullRequest("e1", { head: "sha2", conflicts: true });
    await bench.step();
    expect(bench.mail).toHaveLength(2);

    machine.pullRequest("e1", { head: "sha2", state: "merged" });
    await bench.step();
    expect(bench.job(job.id)).toMatchObject({ state: "completed", watch: { finished: "until" } });
    expect(bench.mail).toHaveLength(2);
  });

  test("ends when it is closed without merging", async () => {
    const bench = await open();
    bench.machine.pullRequest("e1", { pending: 5 });
    const { job } = await bench.service.create(OPERATOR, watchOne);
    await bench.step();
    bench.machine.pullRequest("e1", { state: "closed" });
    await bench.step();
    expect(bench.job(job.id).state).toBe("completed");
  });

  test("is exactly what the same parts put together by hand would be", async () => {
    const bench = await open();
    const made = (await bench.service.create(OPERATOR, watchOne)).job;
    const pullRequest = [PR_URL];
    const byHand = (
      await bench.service.create(OPERATOR, {
        on: {
          events: [
            { event: "pr.checks-failed", where: { pullRequest } },
            { event: "pr.conflicts", where: { pullRequest } },
          ],
          repeat: true,
          until: [
            { event: "pr.merged", where: { pullRequest } },
            { event: "pr.closed", where: { pullRequest } },
          ],
          limits: { withoutProgress: 10, failedReads: 8, quietMinutes: 15 },
        },
        action: {
          kind: "tell",
          to: { kind: "event", role: "opener" },
          message: (byId("watch-pull-request").action as unknown as ScheduleTellAction).message,
        },
      })
    ).job;
    expect([made.trigger, made.action]).toEqual([byHand.trigger, byHand.action]);
  });

  test("shows the result in the alerts pane when the tab is closed, and starts nothing", async () => {
    const bench = await open();
    bench.machine.pullRequest("e1", { pending: 5 });
    const { job } = await bench.service.create(OPERATOR, watchOne);
    await bench.step();
    bench.openTabs.delete("e1/opener");
    bench.machine.pullRequest("e1", { failed: 1 });
    await bench.step();
    expect(bench.mail).toEqual([]);
    expect(bench.calls).toEqual([]);
    expect(bench.job(job.id).watch!.notices).toMatchObject([
      { kind: "result", channel: "alerts", environmentId: "e1" },
    ]);
  });

  test("pauses and says why when it keeps failing without progress", async () => {
    const bench = await open();
    bench.machine.pullRequest("e1", { pending: 5 });
    const { job } = await bench.service.create(OPERATOR, watchOne);
    await bench.step();
    for (let round = 1; round <= 11; round += 1) {
      bench.clock.now += 10 * 60_000;
      bench.machine.pullRequest("e1", { head: `sha-${round}`, failed: 1 });
      await bench.step();
    }
    expect(bench.mail).toHaveLength(10);
    const saved = bench.job(job.id);
    expect(saved).toMatchObject({ state: "paused", pausedReason: "limit-reached" });
    expect(saved.watch!.notices.at(-1)!.body).toContain("without progress");
  });
});

describe("watching every pull request of a project", () => {
  test("covers one an agent opens later; without it nothing is watched", async () => {
    const bench = await open();
    const { machine } = bench;
    machine.projects.push({ id: "p2", name: "Other" } as never);
    machine.environments.push(environment("e3", { projectId: "p2", prUrl: `${OTHER_PR}9` }));
    machine.sessions.push(session("e3", "third", ended("r3")));
    bench.openTabs.add("e3/third");
    const { job } = await bench.service.create(
      OPERATOR,
      use("watch-pull-request", { project: "p1" }),
    );
    expect(job.name).toBe("Watch pull requests: Widgets");
    await bench.step();

    // Both are opened after it was turned on, one of them in another project.
    machine.pullRequest("e2", { pending: 5 });
    machine.pullRequest("e3", { pending: 5 });
    await bench.step();
    machine.pullRequest("e2", { failed: 1 });
    machine.pullRequest("e3", { failed: 1 });
    await bench.step();
    expect(bench.mail.map(({ toTabId }) => toTabId)).toEqual(["second"]);

    // One of them merging does not end it.
    machine.pullRequest("e2", { state: "merged" });
    await bench.step();
    expect(bench.job(job.id).state).toBe("active");
  });

  test("needs a project or a pull request, so it is never everything by accident", async () => {
    const bench = await open();
    await expect(bench.service.create(OPERATOR, use("watch-pull-request"))).rejects.toThrow(
      "project is required unless pullRequest is given",
    );
  });
});

describe("tell me when all of these agents finish", () => {
  const agents = ["e1/opener", "e2/second"];
  const working = (machine: Machine, tab: 0 | 1) => {
    machine.sessions[tab] = {
      ...machine.sessions[tab]!,
      dispatchedRequestIds: [`busy-${tab}`],
      turnOutcomes: [],
    };
    machine.activities.set(machine.sessions[tab]!.logicalSessionKey, "working");
  };
  const finish = (machine: Machine, tab: 0 | 1) => {
    Object.assign(machine.sessions[tab]!, ended(`busy-${tab}`));
    machine.activities.set(machine.sessions[tab]!.logicalSessionKey, "idle");
  };

  test("fires once, when the last one finishes", async () => {
    const bench = await open();
    working(bench.machine, 0);
    working(bench.machine, 1);
    const { job } = await bench.service.create(OPERATOR, use("agents-finished", { agents }));
    await bench.step();
    finish(bench.machine, 0);
    await bench.step();
    expect(bench.job(job.id).fires).toEqual([]);
    finish(bench.machine, 1);
    await bench.step();
    await bench.step();
    const saved = bench.job(job.id);
    expect(saved.state).toBe("completed");
    expect(saved.fires).toHaveLength(1);
    expect(saved.watch!.notices).toMatchObject([{ kind: "result", channel: "alerts" }]);
  });

  test("waits for one that finished before and works again", async () => {
    const bench = await open();
    await bench.service.create(OPERATOR, {
      on: { events: [{ event: "turn.ended" }], repeat: true },
      action: { kind: "tell", to: { kind: "owner" }, message: "Finished" },
    });
    await bench.step();
    bench.machine.activities.set("env-e1:opener", "working");
    const { job } = await bench.service.create(OPERATOR, use("agents-finished", { agents }));
    await bench.step();
    expect(bench.job(job.id).fires).toEqual([]);
    working(bench.machine, 0);
    await bench.step();
    finish(bench.machine, 0);
    await bench.step();
    expect(bench.job(job.id).fires).toHaveLength(1);
  });

  test("finds what finished while the backend was stopped, and fires once", async () => {
    const first = await open();
    working(first.machine, 0);
    working(first.machine, 1);
    const { job } = await first.service.create(OPERATOR, use("agents-finished", { agents }));
    await first.step();
    await first.service.stop();
    first.storage.close();
    finish(first.machine, 0);
    finish(first.machine, 1);
    first.machine.activities.clear();
    const second = await benches.open({
      dir: first.dir,
      clock: first.clock,
      sources: createEventSources(first.machine.host),
      templates: AUTOMATION_TEMPLATES,
    });
    await second.step();
    await second.step();
    expect(second.job(job.id).fires).toHaveLength(1);
  });

  test("tells when time runs out, and who had not finished", async () => {
    const bench = await open();
    working(bench.machine, 0);
    working(bench.machine, 1);
    const { job } = await bench.service.create(
      OPERATOR,
      use("agents-finished", { agents, minutes: "30" }),
    );
    await bench.step();
    finish(bench.machine, 0);
    await bench.step();
    bench.clock.now += 31 * 60_000;
    await bench.step();
    const [fire] = bench.job(job.id).fires;
    expect(fire!.cause).toMatchObject({ reason: "deadline" });
    expect(fire!.cause!.outstanding).toHaveLength(1);
    expect(fire!.cause!.outstanding![0]).toContain("env e2");
  });
});

describe("when this pull request merges, launch an environment", () => {
  const values = { pullRequest: PR_URL, project: "p1", prompt: "Write the release notes." };

  test("launches once, after the merge", async () => {
    const bench = await open();
    bench.machine.pullRequest("e1", { pending: 5 });
    const { job } = await bench.service.create(OPERATOR, use("launch-after-merge", values));
    await bench.step();
    expect(bench.calls).toEqual([]);
    bench.machine.pullRequest("e1", { state: "merged" });
    await bench.step();
    await bench.step();
    expect(bench.calls).toHaveLength(1);
    expect(bench.calls[0]).toMatchObject({
      action: "environment.launch",
      input: { projectId: "p1", agent: "claude", type: "local" },
    });
    expect(JSON.stringify(bench.calls[0]!.input)).toContain("Write the release notes.");
    expect(bench.job(job.id).state).toBe("completed");
  });

  test("launches at once when it has already merged", async () => {
    const bench = await open();
    bench.machine.pullRequest("e1", { state: "merged" });
    await bench.service.create(OPERATOR, use("launch-after-merge", values));
    await bench.step();
    expect(bench.calls).toHaveLength(1);
  });
});
