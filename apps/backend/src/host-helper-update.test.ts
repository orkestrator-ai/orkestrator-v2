import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  standaloneLayout,
  writeServiceConfig,
} from "@orkestrator/protocol/node/standalone-service";
import type { HostRestartImpact } from "@orkestrator/protocol/host-maintenance";
import { HostMaintenanceService } from "./core/host-maintenance.js";
import { createStandaloneUpdater } from "./host-standalone-updater.js";
import {
  createUpdateHelperLink,
  type HelperStatus,
  type UpdateHelperLink,
} from "./portable-worker/helper.js";

let dataDir: string;
const cleanups: Array<() => void> = [];

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "ork-helper-update-"));
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  await rm(dataDir, { recursive: true, force: true });
});

type Request = NonNullable<HelperStatus["request"]>;

/** The helper on the Docker host, as the backend sees it. */
function fakeHelper() {
  const state = {
    request: null as Request | null,
    on: true,
    asked: [] as string[],
    reads: 0,
    containerVersion: "2.43.0-beta",
  };
  const link: UpdateHelperLink = {
    status: () => {
      state.reads += 1;
      return state.on ? { request: state.request } : null;
    },
    ask: (id, restart) => void state.asked.push(`${id} ${restart ? "yes" : "no"}`),
    clear: () => void state.asked.push("cleared"),
    reading: () => ({ containerVersion: state.containerVersion, helper: state.on }),
  };
  const says = (id: string, answer: Partial<Request> & Pick<Request, "state">) => {
    state.request = { id, version: null, message: null, ...answer };
  };
  /** Until the backend has read the current report and gone on to read it again. */
  const seen = () => {
    const from = state.reads;
    return until(() => state.reads >= from + 3);
  };
  return { state, link, says, seen };
}

/**
 * The same helper behind the worker's real files: `says` writes its report as
 * `worker-helper` does, and `request` is what it would read.
 */
function fileHelper() {
  const directory = path.join(dataDir, "runtime", "helper");
  mkdirSync(directory, { recursive: true });
  const real = createUpdateHelperLink({ runtime: path.dirname(directory), seed: dataDir });
  /** The jobs whose request was withdrawn, once that has happened. */
  const withdrawn: Array<string | undefined> = [];
  const link: UpdateHelperLink = {
    ...real,
    clear: (id) => {
      real.clear(id);
      withdrawn.push(id);
    },
  };
  const says = (id: string, state: string, version = "-") =>
    writeFileSync(path.join(directory, "status"), `${id}\n${state}\n${version}\n\n`);
  const requestFile = path.join(directory, "request");
  const request = () => (existsSync(requestFile) ? readFileSync(requestFile, "utf8") : null);
  says("-", "-");
  return { link, says, request, requestFile, withdrawn };
}

async function backend(
  helper: { link: UpdateHelperLink },
  options: {
    version?: string;
    impact?: () => HostRestartImpact;
    latest?: string;
    timing?: { lostContactMs?: number; prepareMs?: number; beginMs?: number };
  } = {},
) {
  const version = options.version ?? "2.43.0-beta";
  const layout = standaloneLayout(dataDir);
  await writeServiceConfig(layout, {
    version: 1,
    dataDir,
    bun: "/usr/local/bin/bun",
    bunVersion: "1.5.0",
    args: [],
    installedAt: "2026-12-22T00:00:00Z",
  });
  const service = new HostMaintenanceService({
    dataDir,
    updater: "standalone",
    version,
    emit: () => undefined,
  });
  service.setReaders({
    worker: helper.link.reading,
    ...(options.impact ? { impact: async () => options.impact!() } : {}),
  });
  service.init();
  service.markReady();
  const shutdown = mock(() => undefined);
  const run = mock(async () => {
    throw new Error("the backend's own installer ran");
  });
  const updater = createStandaloneUpdater({
    service,
    layout,
    dataDir,
    currentVersion: version,
    shutdown,
    run,
    fetchImpl: mock(async () =>
      Response.json({ beta: options.latest ?? "2.43.1-beta" }),
    ) as unknown as typeof fetch,
    portable: true,
    helper: helper.link,
    helperTiming: { pollMs: 2, lostContactMs: 60, ...options.timing },
    restartDelayMs: 20,
    idlePollMs: 2,
  });
  updater.start();
  const stop = () => {
    updater.stop();
    service.close();
  };
  cleanups.push(stop);
  return { service, shutdown, run, stop };
}

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(2);
  }
}

test("the job prepares, restarts the worker and settles in the backend that comes up", async () => {
  const helper = fakeHelper();
  const first = await backend(helper);
  const job = first.service.requestUpdate({ requestedVersion: null });
  await until(() => helper.state.asked.includes(`${job.id} no`));
  helper.says(job.id, { state: "preparing" });
  await until(() => first.service.job(job.id)?.state === "downloading");
  // Nothing may restart before the helper has checked the new worker.
  await helper.seen();
  expect(helper.state.asked).not.toContain(`${job.id} yes`);
  helper.says(job.id, { state: "ready", version: "2.43.1-beta" });
  await until(() => helper.state.asked.includes(`${job.id} yes`));
  expect(first.service.job(job.id)).toMatchObject({
    state: "restarting",
    targetVersion: "2.43.1-beta",
    helper: true,
  });
  helper.says(job.id, { state: "updating", version: "2.43.1-beta" });
  // The container is replaced: this backend ends and never ran its own installer.
  first.stop();
  expect(first.run).not.toHaveBeenCalled();
  expect(first.shutdown).not.toHaveBeenCalled();

  helper.state.containerVersion = "2.43.1-beta";
  const second = await backend(helper, { version: "2.43.1-beta" });
  // The update is not done while the helper can still go back.
  expect(second.service.job(job.id)?.state).toBe("restarting");
  helper.says(job.id, { state: "finishing", version: "2.43.1-beta" });
  await helper.seen();
  expect(second.service.job(job.id)?.state).toBe("restarting");
  helper.says(job.id, {
    state: "succeeded",
    version: "2.43.1-beta",
    message: "1 of 2 container environments did not start again.",
  });
  await until(() => second.service.job(job.id)?.state === "succeeded");
  expect(second.service.job(job.id)).toMatchObject({
    fromVersion: "2.43.0-beta",
    targetVersion: "2.43.1-beta",
    note: "1 of 2 container environments did not start again.",
    error: null,
  });
  expect(helper.state.asked.at(-1)).toBe("cleared");
});

test("a restored worker shows why the update failed", async () => {
  const helper = fakeHelper();
  const first = await backend(helper);
  const job = first.service.requestUpdate({ requestedVersion: null });
  helper.says(job.id, { state: "ready", version: "2.43.1-beta" });
  await until(() => first.service.job(job.id)?.state === "restarting");
  first.stop();
  const restored = await backend(helper);
  expect(restored.service.job(job.id)?.state).toBe("restarting");
  helper.says(job.id, {
    state: "failed",
    message: "The new worker did not start. Restored the previous worker.",
  });
  await until(() => restored.service.job(job.id)?.state === "failed");
  expect(restored.service.job(job.id)?.error).toBe(
    "The new worker did not start. Restored the previous worker.",
  );
});

test("a cancel while waiting for idle withdraws the request and replaces nothing", async () => {
  const helper = fakeHelper();
  const { service } = await backend(helper, {
    impact: () => ({
      workingAgents: 1,
      waitingAgents: 0,
      activePipelines: 0,
      terminals: 0,
      hostServers: 0,
      measuredAt: "2026-12-22T00:00:00Z",
    }),
  });
  const job = service.requestUpdate({ requestedVersion: null, drain: "when-idle" });
  helper.says(job.id, { state: "ready", version: "2.43.1-beta" });
  await until(() => service.job(job.id)?.state === "waiting-for-idle");
  service.cancelUpdate(job.id);
  // Withdrawing is the last thing the updater does for a job.
  await until(() => helper.state.asked.at(-1) === "cleared");
  expect(helper.state.asked).not.toContain(`${job.id} yes`);
  expect(service.job(job.id)?.state).toBe("cancelled");
});

test("a helper that cannot prepare, has nothing newer or goes silent fails the job", async () => {
  const helper = fakeHelper();
  const { service } = await backend(helper);
  const failure = async (answer: (id: string) => void) => {
    const job = service.requestUpdate({ requestedVersion: null });
    answer(job.id);
    await until(() => service.job(job.id)?.state === "failed");
    return service.job(job.id)?.error;
  };
  expect(
    await failure((id) => helper.says(id, { state: "failed", message: "Could not pull." })),
  ).toBe("Could not pull.");
  expect(await failure((id) => helper.says(id, { state: "current", version: "2.43.0-beta" }))).toBe(
    "No worker update is available; 2.43.0-beta is the newest release for this channel",
  );
  expect(await failure(() => setTimeout(() => (helper.state.on = false), 10))).toBe(
    "The update helper on the Docker host stopped answering",
  );
  expect(helper.state.asked.some((line) => line.endsWith(" yes"))).toBe(false);
});

test("a helper that never reports a result leaves the verdict to the running version", async () => {
  const helper = fakeHelper();
  const first = await backend(helper);
  const job = first.service.requestUpdate({ requestedVersion: null });
  helper.says(job.id, { state: "ready", version: "2.43.1-beta" });
  await until(() => first.service.job(job.id)?.state === "restarting");
  first.stop();
  helper.state.on = false;
  const second = await backend(helper, { version: "2.43.1-beta" });
  await until(() => second.service.job(job.id)?.state === "succeeded");

  helper.state.on = true;
  const next = second.service.requestUpdate({ requestedVersion: null });
  helper.says(next.id, { state: "ready", version: "2.43.2-beta" });
  await until(() => second.service.job(next.id)?.state === "restarting");
  second.stop();
  helper.state.on = false;
  const third = await backend(helper, { version: "2.43.1-beta" });
  await until(() => third.service.job(next.id)?.state === "failed");
  expect(third.service.job(next.id)?.error).toContain("Run ork-worker doctor");
});

test("a go-ahead that was lost with the worker's restart ends the job and leaves room for another", async () => {
  const helper = fakeHelper();
  const first = await backend(helper);
  const job = first.service.requestUpdate({ requestedVersion: null });
  helper.says(job.id, { state: "ready", version: "2.43.1-beta" });
  await until(() => first.service.job(job.id)?.state === "restarting");
  first.stop();
  // The runtime directory is gone. The helper never read restart=yes, and goes
  // on reporting what it saved.
  helper.state.asked.length = 0;
  const second = await backend(helper);
  // Withdrawn at once: the worker that has just come back must not restart.
  expect(helper.state.asked).toEqual(["cleared"]);
  await until(() => second.service.job(job.id)?.state === "failed");
  expect(second.service.job(job.id)?.error).toContain("did not begin the update");
  const next = second.service.requestUpdate({ requestedVersion: null });
  expect(next.id).not.toBe(job.id);
  await until(() => helper.state.asked.includes(`${next.id} no`));
});

test("a helper that never begins an allowed update is not followed for good", async () => {
  const helper = fakeHelper();
  const { service } = await backend(helper, { timing: { lostContactMs: 2_000, beginMs: 40 } });
  const job = service.requestUpdate({ requestedVersion: null });
  helper.says(job.id, { state: "ready", version: "2.43.1-beta" });
  await until(() => service.job(job.id)?.state === "failed");
  expect(service.job(job.id)?.error).toContain("did not begin the update");
  expect(helper.state.asked.at(-1)).toBe("cleared");
});

test("a preparation that only keeps reporting ends at its deadline", async () => {
  const helper = fakeHelper();
  const { service } = await backend(helper, { timing: { lostContactMs: 2_000, prepareMs: 40 } });
  const job = service.requestUpdate({ requestedVersion: null });
  helper.says(job.id, { state: "preparing" });
  await until(() => service.job(job.id)?.state === "failed");
  expect(service.job(job.id)?.error).toContain("did not finish preparing the update");
  expect(helper.state.asked).toEqual(["cleared", `${job.id} no`, "cleared"]);
});

test("an update asked for right after a cancel keeps its request and completes", async () => {
  const helper = fileHelper();
  const { service } = await backend(helper);
  const canceled = service.requestUpdate({ requestedVersion: null });
  await until(() => helper.request() === `update=${canceled.id} restart=no\n`);
  service.cancelUpdate(canceled.id);
  const next = service.requestUpdate({ requestedVersion: null });
  // The canceled job cleans up after the next one has asked.
  await until(() => helper.withdrawn.includes(canceled.id));
  expect(helper.request()).toBe(`update=${next.id} restart=no\n`);
  helper.says(next.id, "ready", "2.43.1-beta");
  await until(() => helper.request() === `update=${next.id} restart=yes\n`);
  helper.says(next.id, "succeeded", "2.43.1-beta");
  await until(() => service.job(next.id)?.state === "succeeded");
  expect(service.job(canceled.id)).toBeNull();
  expect(helper.request()).toBeNull();
});

test("a directory in the place of the request stops neither the backend nor its own updates", async () => {
  const helper = fileHelper();
  mkdirSync(path.join(helper.requestFile, "inside"), { recursive: true });
  const { service, run, stop } = await backend(helper);
  const job = service.requestUpdate({ requestedVersion: null });
  await until(() => service.job(job.id)?.state === "failed");
  expect(service.job(job.id)?.error).toContain(
    "request for the update helper could not be written",
  );
  expect(run).not.toHaveBeenCalled();
  stop();
  // With the helper off, the backend's own updater goes on as before.
  await rm(path.join(path.dirname(helper.requestFile), "status"));
  const second = await backend(helper);
  const own = second.service.requestUpdate({ requestedVersion: null });
  await until(() => second.service.job(own.id)?.state === "failed");
  expect(second.run).toHaveBeenCalled();
  expect(existsSync(path.join(helper.requestFile, "inside"))).toBe(true);
});

test("a container that catches up with a newer backend is not reported as its downgrade", async () => {
  const helper = fakeHelper();
  const first = await backend(helper, { version: "2.43.3-beta" });
  const job = first.service.requestUpdate({ requestedVersion: null });
  helper.says(job.id, { state: "ready", version: "2.43.2-beta" });
  await until(() => first.service.job(job.id)?.state === "restarting");
  first.stop();
  helper.state.containerVersion = "2.43.2-beta";
  helper.says(job.id, { state: "succeeded", version: "2.43.2-beta" });
  const second = await backend(helper, { version: "2.43.3-beta" });
  await until(() => second.service.job(job.id)?.state === "succeeded");
  expect(second.service.job(job.id)).toMatchObject({
    fromVersion: "2.43.3-beta",
    targetVersion: "2.43.3-beta",
    containerVersion: "2.43.2-beta",
  });
});

test("a job for another release than the channel's newest stays with the backend's updater", async () => {
  const helper = fakeHelper();
  const { service, run } = await backend(helper);
  const job = service.requestUpdate({ requestedVersion: "2.43.1-beta" });
  helper.says(job.id, { state: "ready", version: "2.44.0-beta" });
  await until(() => service.job(job.id)?.state === "failed");
  expect(run).toHaveBeenCalled();
  expect(service.job(job.id)?.helper).toBeFalsy();
  expect(helper.state.asked).toEqual(["cleared", `${job.id} no`, "cleared"]);
});

test("without a helper the backend updates itself as before", async () => {
  const helper = fakeHelper();
  helper.state.on = false;
  const { service, run } = await backend(helper);
  const job = service.requestUpdate({ requestedVersion: null });
  await until(() => service.job(job.id)?.state === "failed");
  expect(run).toHaveBeenCalled();
  expect(service.job(job.id)?.helper).toBeFalsy();
  expect(helper.state.asked).toEqual(["cleared"]);
});

test("the snapshot compares the container with the backend and the newest release", async () => {
  const helper = fakeHelper();
  const { service } = await backend(helper, { version: "2.43.0-beta" });
  expect(service.snapshot().worker).toEqual({
    containerVersion: "2.43.0-beta",
    containerOutdated: false,
    helper: true,
  });
  service.report({
    type: "check",
    latestVersion: "2.43.1-beta",
    updateAvailable: true,
    checkedAt: "2026-12-22T00:00:00Z",
    error: null,
  });
  expect(service.snapshot().worker?.containerOutdated).toBe(true);
  const newer = await backend(helper, { version: "2.43.1-beta" });
  expect(newer.service.snapshot().worker?.containerOutdated).toBe(true);
});
