/**
 * Review validation's launch transport through the real Docker CLI: the
 * backend's own `docker exec -i` arguments, the image's login shell and
 * runtime-env wrapper, and the image's Bun, with the control program, plan and
 * worker travelling over stdin. `validation-worker.transport.test.ts` runs the
 * same container-side argv on the host; this file proves the Docker CLI
 * forwards the request and its EOF, and that the detached worker outlives the
 * `docker exec` that launched it.
 *
 * Opt-in: `ORKESTRATOR_TEST_DOCKER_IMAGE=<an Orkestrator image>`. The
 * container runs with `--network none`, is labelled with a per-run
 * `orkestrator.agent-session` id and is removed afterwards. Only synthetic
 * shell commands run; no provider is called.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  isReviewValidationRun,
  newReviewValidationRun,
  type ReviewValidationPlan,
  type ReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";
import { runCommand } from "../shell.js";
import { dockerValidationControlArgs } from "./validation-service.js";
import {
  REVIEW_VALIDATION_WORKER,
  type ReviewValidationControlAction,
  validationControlRequest,
} from "./validation-worker.js";
import { nearLimitWorker } from "./validation-worker-test-support.js";

const image = process.env.ORKESTRATOR_TEST_DOCKER_IMAGE;
const dockerAvailable =
  Boolean(image) && spawnSync("docker", ["version"], { stdio: "ignore" }).status === 0;

const largeWorker = (run: ReviewValidationRun) =>
  nearLimitWorker(
    { root: "/workspace", run, action: "start" },
    `
  require("node:fs").appendFileSync(input.root + "/.orkestrator/launches", "1");
  ${REVIEW_VALIDATION_WORKER}`,
  );

function inContainer(containerId: string, script: string) {
  const run = spawnSync("docker", ["exec", containerId, "sh", "-c", script], {
    encoding: "utf8",
    timeout: 30_000,
  });
  return { status: run.status, stdout: run.stdout?.trim() ?? "" };
}

const command = (
  id: string,
  shell: string,
  extra: Partial<ReviewValidationPlan["commands"][number]> = {},
) => ({
  id,
  command: shell,
  cwd: ".",
  dependsOn: [],
  resources: [],
  weight: 1 as const,
  timeoutMs: 10_000,
  ...extra,
});

describe.skipIf(!dockerAvailable)("review validation over docker exec -i", () => {
  let containerId = "";
  let headRef = "";

  beforeAll(async () => {
    const started = spawnSync(
      "docker",
      [
        "run",
        "-d",
        "--rm",
        // A reaping PID 1, as real environments have: with a bare `sleep` as
        // PID 1, a finished command stays a zombie that looks alive to the
        // host scheduler, so its reservation is never released.
        "--init",
        "--network",
        "none",
        "--label",
        `orkestrator.agent-session=${randomUUID()}`,
        // Every `docker exec` inherits these. An unmeasured command reserves
        // 4 GiB of the host scheduler's budget (65% of the Docker VM's
        // memory), so on a small VM independent checks would queue instead
        // of running side by side; scheduling is not what this file tests.
        "-e",
        "ORKESTRATOR_TEST_HOST_MEMORY_MIB=65536",
        "-e",
        "ORKESTRATOR_TEST_HOST_WORKERS=8",
        "--entrypoint",
        "sh",
        image!,
        "-c",
        [
          "cd /workspace",
          "git init -q -b main",
          "printf '.orkestrator/\\n' > .gitignore",
          "git add .gitignore",
          "git -c user.email=qa@example.com -c user.name=QA commit -q -m init",
          "exec sleep 600",
        ].join(" && "),
      ],
      { encoding: "utf8" },
    );
    expect(started.status).toBe(0);
    containerId = started.stdout.trim();
    for (let attempt = 0; attempt < 40 && !headRef; attempt += 1) {
      const head = inContainer(containerId, "cd /workspace && git rev-parse HEAD");
      if (head.status === 0) headRef = head.stdout;
      else await Bun.sleep(250);
    }
    expect(headRef).toMatch(/^[a-f0-9]{40}$/);
  }, 60_000);

  afterAll(() => {
    if (containerId) spawnSync("docker", ["rm", "-f", "-v", containerId], { stdio: "ignore" });
  });

  function newRun(commands: ReviewValidationPlan["commands"], prefix = "review-validation-") {
    return newReviewValidationRun(`${prefix}${randomUUID()}`, {
      headRef,
      commands,
      limitations: [],
    });
  }

  async function control(
    run: ReviewValidationRun,
    action: ReviewValidationControlAction,
    options: { worker?: string; resultId?: string; longCheck?: boolean } = {},
  ) {
    const { args, stdin, redactValues } = validationControlRequest(
      {
        root: "/workspace",
        run,
        action,
        resultId: options.resultId,
        longCheck: options.longCheck || undefined,
      },
      options.worker ?? REVIEW_VALIDATION_WORKER,
    );
    const { stdout } = await runCommand(
      "docker",
      dockerValidationControlArgs(containerId, args, options.longCheck === true),
      { stdin, redactValues, timeoutMs: 20_000 },
    );
    const next: unknown = JSON.parse(stdout);
    expect(isReviewValidationRun(next)).toBe(true);
    return next as ReviewValidationRun;
  }

  async function until(
    run: ReviewValidationRun,
    predicate: (next: ReviewValidationRun) => boolean,
    options: { longCheck?: boolean } = {},
  ) {
    const deadline = Date.now() + 30_000;
    let next = await control(run, "status", options);
    while (!predicate(next) && Date.now() < deadline) {
      await Bun.sleep(250);
      next = await control(run, "status", options);
    }
    expect(predicate(next)).toBe(true);
    return next;
  }

  test("a large four-check start runs once, in order, and survives its docker exec", async () => {
    inContainer(
      containerId,
      "rm -f /workspace/.orkestrator/steps /workspace/.orkestrator/launches",
    );
    const run = newRun(
      ["setup", "check", "test", "build"].map((id, index, ids) =>
        command(id, `printf '%s\\n' '${id}' >> .orkestrator/steps && sleep 0.2`, {
          dependsOn: index ? [ids[index - 1]!] : [],
        }),
      ),
    );
    const worker = largeWorker(run);
    expect((await control(run, "start", { worker })).plan).toEqual(run.plan);
    // A repeated start reconnects to the claimed run and launches nothing.
    expect((await control(run, "start", { worker })).id).toBe(run.id);
    const done = await until(run, (next) => next.status === "completed");
    expect(done.results.map((result) => result.status)).toEqual(Array(4).fill("passed"));
    expect(inContainer(containerId, "cat /workspace/.orkestrator/steps").stdout).toBe(
      "setup\ncheck\ntest\nbuild",
    );
    expect(inContainer(containerId, "cat /workspace/.orkestrator/launches").stdout).toBe("1");
  }, 60_000);

  test("stop-command and cancel reach a running worker through fresh docker execs", async () => {
    const run = newRun([
      command("first", "sleep 60", { timeoutMs: 60_000 }),
      command("second", "sleep 59", { timeoutMs: 60_000 }),
    ]);
    await control(run, "start", { worker: largeWorker(run) });
    await until(run, (next) => next.results[0]?.status === "running");
    const stopped = await control(run, "stop-command", { resultId: "first" });
    expect(stopped.results[0]?.status).toBe("incomplete");
    await until(run, (next) => next.results[1]?.status === "running");
    const cancelled = await control(run, "cancel");
    expect(cancelled.status).toBe("cancelled");
    expect(await control(run, "status")).toEqual(cancelled);
  }, 60_000);

  test("the long-check variant runs as the image's agent user", async () => {
    const run = newRun([command("whoami", 'test "$(id -un)" = node')], "long-check-");
    await control(run, "start", { longCheck: true });
    const done = await until(run, (next) => next.status === "completed", { longCheck: true });
    expect(done.results[0]?.status).toBe("passed");
  }, 60_000);

  test("a worker that cannot start settles the claim as failed inside the container", async () => {
    const run = newRun([command("check", "printf ran >> .orkestrator/never")]);
    const failed = await control(run, "start", { worker: "this is not ( valid" });
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe("Validation worker could not start; no command ran");
    expect(await control(run, "start")).toEqual(failed);
    expect(inContainer(containerId, "test -e /workspace/.orkestrator/never").status).not.toBe(0);
  }, 60_000);
});
