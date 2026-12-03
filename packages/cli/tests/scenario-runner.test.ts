import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RunManifest, ScenarioFailure } from "../scenarios/harness.js";
import { runOne, runScenarios } from "../scripts/run-scenarios.js";
import { scenarioOptions, scenarioRuntime } from "./support/scenario-runner.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

test("measures readiness separately from the scenario and writes it to result output", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ork-readiness-manifest-"));
  directories.push(root);
  const manifest = new RunManifest(path.join(root, "manifest.json"));
  const runtime = scenarioRuntime();
  const exit = await runScenarios(
    [
      {
        name: "measured",
        description: "fixture",
        async run() {
          runtime.advance(500);
        },
      },
    ],
    scenarioOptions,
    manifest,
    "measured-run",
    runtime.dependencies,
  );
  expect(exit).toBe(0);
  const output = JSON.parse(await readFile(manifest.file!, "utf8"));
  expect(output.results).toEqual([
    {
      name: "measured",
      passed: true,
      backendReadyMs: 125,
      durationMs: 625,
      cleanupErrors: [],
    },
  ]);
  expect(runtime.stopped).toEqual(runtime.roots);
  expect(runtime.removed).toEqual(runtime.roots);
});

test("readiness stays null in result output if backend startup fails", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ork-unready-manifest-"));
  directories.push(root);
  const manifest = new RunManifest(path.join(root, "manifest.json"));
  const runtime = scenarioRuntime();
  runtime.dependencies.startIsolatedBackend = async () => {
    runtime.advance(60_000);
    throw new Error("backend never ready");
  };
  let ran = false;
  expect(
    await runScenarios(
      [
        {
          name: "unready",
          description: "fixture",
          async run() {
            ran = true;
          },
        },
      ],
      scenarioOptions,
      manifest,
      "unready-run",
      runtime.dependencies,
    ),
  ).toBe(1);
  const output = JSON.parse(await readFile(manifest.file!, "utf8"));
  expect(output.results[0]).toEqual({
    name: "unready",
    passed: false,
    backendReadyMs: null,
    durationMs: 60_000,
    cleanupErrors: [],
  });
  expect(ran).toBe(false);
  expect(runtime.removed).toEqual(runtime.roots);
});

test("keep-on-failure preserves the root when only cleanup failed", async () => {
  const runtime = scenarioRuntime();
  const result = await runOne(
    {
      name: "cleanup-failure",
      description: "fixture",
      async run(context) {
        directories.push(context.root);
        context.cleanup.push({
          label: "owned resource",
          async run() {
            throw new Error("refused");
          },
        });
      },
    },
    { ...scenarioOptions, keepOnFailure: true },
    new RunManifest(null),
    runtime.dependencies,
  );
  expect(result.passed).toBe(false);
  expect(result.cleanupErrors).toEqual(["owned resource: refused"]);
  expect(runtime.removed).toEqual([]);
  expect(runtime.stopped).toEqual(runtime.roots);
});

test.each([[false], [true]] as const)(
  "records a backend stop timeout and runs the next scenario with keepOnFailure=%s",
  async (keepOnFailure) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ork-stop-timeout-manifest-"));
    directories.push(root);
    const manifest = new RunManifest(path.join(root, "manifest.json"));
    const runtime = scenarioRuntime();
    const start = runtime.dependencies.startIsolatedBackend;
    const diagnostic = "Isolated backend did not report an exit after SIGTERM and SIGKILL";
    runtime.dependencies.startIsolatedBackend = async (options) => {
      const backend = await start(options);
      directories.push(backend.root);
      if (runtime.roots.length === 1) {
        backend.stop = async () => {
          throw new ScenarioFailure(diagnostic);
        };
      }
      return backend;
    };
    const steps: string[] = [];
    const exit = await runScenarios(
      [
        {
          name: "stop-timeout",
          description: "fixture",
          async prepare() {
            return async () => {
              steps.push("undo prepare");
            };
          },
          async run() {
            steps.push("first scenario");
          },
        },
        {
          name: "next",
          description: "fixture",
          async run() {
            steps.push("next scenario");
          },
        },
      ],
      { ...scenarioOptions, keepOnFailure },
      manifest,
      "stop-timeout-run",
      runtime.dependencies,
    );
    expect(exit).toBe(1);
    expect(steps).toEqual(["first scenario", "undo prepare", "next scenario"]);
    const [first, second] = runtime.roots as [string, string];
    expect(runtime.removed).toEqual(keepOnFailure ? [second] : [first, second]);
    if (keepOnFailure) expect((await stat(first)).isDirectory()).toBe(true);
    else await expect(stat(first)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(second)).rejects.toMatchObject({ code: "ENOENT" });
    const output = JSON.parse(await readFile(manifest.file!, "utf8"));
    const cleanupError = `backend stop: ${diagnostic}`;
    expect(output.cleanupErrors).toEqual([`stop-timeout: ${cleanupError}`]);
    expect(output.results).toMatchObject([
      { name: "stop-timeout", passed: false, cleanupErrors: [cleanupError] },
      { name: "next", passed: true, cleanupErrors: [] },
    ]);
  },
);
