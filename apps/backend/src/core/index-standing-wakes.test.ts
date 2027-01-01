/** That the composition root runs the standing wakes where the scenario tests assume it does. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BackendActivityJob } from "./backend-activity-jobs.js";
import { OrkestratorBackend } from "./index.js";
import { ManualTime } from "./recurring/test-support.js";

interface Internals {
  activityJobs: { jobs: BackendActivityJob[] };
  coordinators: {
    reconcileWorkflowNotifications(): Promise<void>;
    reconcileWorkerDelegations(): Promise<void>;
  };
  standingWakes: { sweep(): Promise<void>; beforeMail(environmentId: string): Promise<void> };
  nativeAgents: { options: { beforeMailInject(environmentId: string): Promise<void> } };
}

let dataDir: string;
let backend: OrkestratorBackend;
let internals: Internals;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "ork-standing-wakes-wiring-"));
  // A manual clock: the recurring jobs run only when a test runs them.
  const time = new ManualTime(0);
  backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
    agentTools: {
      start: async () => undefined,
      stop: async () => undefined,
      connection: () => ({ url: "http://127.0.0.1:43210/mcp", token: "fixture" }),
      revokeEnvironment: () => undefined,
    },
    startupReapers: { localServers: async () => [], claudeTmuxRuntimes: async () => [] },
    activityJobClock: { now: time.now, timers: time.timerFactory },
  });
  internals = backend as unknown as Internals;
});
afterEach(async () => {
  await backend.shutdown();
  await rm(dataDir, { recursive: true, force: true });
});

test("the coordinator repair job looks for idle coordinators last, after it reported what ended", async () => {
  await backend.init();
  const repair = internals.activityJobs.jobs.find(({ name }) => name === "coordinator-repair")!;
  // Joins the pass that startup may still have under way.
  await repair.run();
  const steps: string[] = [];
  internals.coordinators.reconcileWorkflowNotifications = async () => void steps.push("notices");
  internals.coordinators.reconcileWorkerDelegations = async () => void steps.push("delegations");
  internals.standingWakes.sweep = async () => void steps.push("sweep");
  await repair.run();
  expect(steps).toEqual(["notices", "delegations", "sweep"]);
});

test("mail lets a wake's outcome be read before its turn, and goes on when that fails", async () => {
  const asked: string[] = [];
  internals.standingWakes.beforeMail = async (environmentId) => {
    asked.push(environmentId);
    throw new Error("unreadable");
  };
  await internals.nativeAgents.options.beforeMailInject("coordinator:c:main");
  expect(asked).toEqual(["coordinator:c:main"]);
});
