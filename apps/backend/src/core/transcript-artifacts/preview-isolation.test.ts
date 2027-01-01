/**
 * Isolation policy of the preview runner, without a browser: authored
 * JavaScript is refused in process mode unless explicitly allowed, process
 * workers get a scrubbed environment and a private scratch HOME/TMPDIR/cwd
 * that is removed after exit, unverified exits quarantine their slot until a
 * bounded reaper confirms the boundary is gone, and Mermaid math labels are
 * refused with a specific diagnostic.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { DEFAULT_PREVIEW_PROFILE } from "@orkestrator/protocol/transcript-artifacts-validation";

import type { PreviewJob } from "./contracts.js";
import { mermaidRendererBundleHash } from "./dependency-manifest.js";
import { MERMAID_MATH_LABELS_UNSUPPORTED, detectMermaidMathLabels } from "./mermaid-svg.js";
import {
  PROCESS_INTERACTIVE_REFUSAL,
  TranscriptPreviewRunner,
  type PreviewRunnerOptions,
} from "./preview-runner.js";
import {
  containerGone,
  processWorkerEnv,
  type ExitReport,
  type SupervisedJob,
  type SupervisedOutcome,
} from "./preview-supervisor.js";

import { PAGE_RENDERING_VERSION } from "./preview-worker-protocol.js";
import { nextAfterPreview } from "./service-verification.js";

import * as supervisor from "./preview-supervisor.js";

const FAKE_WORKER = path.join(import.meta.dir, "fixtures", "fake-preview-worker.ts");

let runner: TranscriptPreviewRunner | undefined;
afterEach(async () => {
  await runner?.close();
  runner = undefined;
});

function create(options: Partial<PreviewRunnerOptions> = {}) {
  runner = new TranscriptPreviewRunner({
    isolation: "process",
    executablePath: () => "/bin/sh",
    workerCommand: () => ({
      command: process.execPath,
      args: [FAKE_WORKER, `--fake-launcher-pid=${process.pid}`],
    }),
    ...options,
  });
  return runner;
}

let operation = 0;
const scope = (environmentId = `env-${operation}`) => ({
  environmentId,
  conversationKey: `c${++operation}`,
  operationId: `op_isolation${String(operation).padStart(6, "0")}`,
});

const INTERACTIVE: PreviewJob = {
  kind: "html-interactive",
  preparedDocument: "<!doctype html><p>x</p>",
  contentSecurityPolicy: "default-src 'none'; script-src 'none'; sandbox allow-scripts",
  profile: DEFAULT_PREVIEW_PROFILE,
  probes: [],
};

describe("interactive isolation policy", () => {
  test("process mode refuses authored JavaScript by default and says why", async () => {
    const target = create();
    await expect(
      target.run(INTERACTIVE, scope(), new AbortController().signal),
    ).rejects.toMatchObject({
      error: { code: "renderer_unavailable", message: PROCESS_INTERACTIVE_REFUSAL },
    });
    expect(PROCESS_INTERACTIVE_REFUSAL).toContain(
      "ORKESTRATOR_ARTIFACT_PREVIEW_ALLOW_PROCESS_INTERACTIVE=0",
    );
    expect(target.status()).toMatchObject({
      available: true,
      isolation: "process",
      interactiveIsolation: "unavailable",
      interactiveReason: PROCESS_INTERACTIVE_REFUSAL,
      isolationSelection: "configured",
    });
    // Static HTML and Mermaid execute no authored code and still run in process mode.
    const mermaid = await target.run(
      { kind: "mermaid", source: "sleep:1", theme: "light" },
      scope(),
      new AbortController().signal,
    );
    expect(mermaid.ok).toBe(true);
  });

  test("an allowed host lets interactive jobs reach a process worker and reports it", async () => {
    const target = create({ allowProcessInteractive: true, isolationSelection: "auto" });
    expect(target.status()).toMatchObject({
      interactiveIsolation: "process",
      isolationSelection: "auto",
    });
    // The fake worker answers with a mermaid-shaped result, so the job fails
    // on evidence, not on admission: it was not refused.
    const result = await target.run(INTERACTIVE, scope(), new AbortController().signal);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).not.toBe("renderer_unavailable");
  });

  test("container mode reports container isolation for interactive jobs and its image pin", () => {
    const target = create({
      isolation: "container",
      container: {
        docker: "/nonexistent/docker",
        image: `sha256:${"a".repeat(64)}`,
        pinned: true,
        user: "pwuser",
      },
    });
    expect(target.status()).toMatchObject({
      isolation: "container",
      interactiveIsolation: "container",
      workerImage: { reference: `sha256:${"a".repeat(64)}`, pinned: true },
    });
  });
});

describe("process worker hardening", () => {
  test("the worker gets no inherited secrets and a private HOME/TMPDIR/cwd that is removed", async () => {
    const secret = `canary-env-${Math.random().toString(36).slice(2)}`;
    const fileCanary = `canary-file-${Math.random().toString(36).slice(2)}`;
    const fakeHome = mkdtempSync(path.join(tmpdir(), "ork-fake-home-"));
    writeFileSync(path.join(fakeHome, "canary.txt"), fileCanary);
    const saved = { HOME: process.env.HOME, secret: process.env.ORK_TEST_CANARY_SECRET };
    process.env.HOME = fakeHome;
    process.env.ORK_TEST_CANARY_SECRET = secret;
    const exits: Array<{ verified: boolean; scratchDir?: string | null }> = [];
    try {
      const target = create({ onWorkerExit: (report) => exits.push(report) });
      const result = await target.run(
        { kind: "mermaid", source: "env-report", theme: "light" },
        scope(),
        new AbortController().signal,
      );
      expect(result.ok).toBe(true);
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(secret);
      expect(serialized).not.toContain(fileCanary);
      expect(serialized).not.toContain(fakeHome);
      const report = JSON.parse(
        result.diagnostics.find((entry) => entry.code === "env-report")!.message,
      ) as { env: Record<string, string>; cwd: string; file: string | null };
      const allowed = Object.keys(processWorkerEnv("/x", process.env));
      // Bun may add a few runtime-internal variables of its own; nothing else is inherited.
      for (const key of Object.keys(report.env))
        expect(allowed.includes(key) || /^(BUN_|_$|PWD$|OLDPWD$|SHLVL$)/.test(key)).toBe(true);
      expect(report.env.ORK_TEST_CANARY_SECRET).toBeUndefined();
      expect(report.env.PATH).toBe("/usr/bin:/bin:/usr/sbin:/sbin");
      expect(report.file).toBeNull();
      const scratch = realpathSync(report.env.HOME!);
      expect(realpathSync(report.env.TMPDIR!)).toBe(scratch);
      expect(realpathSync(report.cwd)).toBe(scratch);
      expect(path.basename(scratch)).toMatch(/^ork-artifact-preview-/);

      const deadline = Date.now() + 10_000;
      while (target.stats().running > 0 && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 25));
      expect(exits).toHaveLength(1);
      expect(exits[0]!.verified).toBe(true);
      expect(realpathSync(path.dirname(exits[0]!.scratchDir!))).toBe(
        realpathSync(path.dirname(scratch)),
      );
      expect(existsSync(exits[0]!.scratchDir!)).toBe(false);
    } finally {
      process.env.HOME = saved.HOME;
      if (saved.secret === undefined) delete process.env.ORK_TEST_CANARY_SECRET;
      else process.env.ORK_TEST_CANARY_SECRET = saved.secret;
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  test("the configured scratch root holds the worker's private TMPDIR", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ork-scratch-root-"));
    const exits: Array<{ verified: boolean; scratchDir?: string | null }> = [];
    try {
      const target = create({ scratchRoot: root, onWorkerExit: (report) => exits.push(report) });
      const result = await target.run(
        { kind: "mermaid", source: "env-report", theme: "light" },
        scope(),
        new AbortController().signal,
      );
      expect(result.ok).toBe(true);
      const report = JSON.parse(
        result.diagnostics.find((entry) => entry.code === "env-report")!.message,
      ) as { env: Record<string, string> };
      expect(realpathSync(path.dirname(report.env.TMPDIR!))).toBe(realpathSync(root));

      const deadline = Date.now() + 10_000;
      while (target.stats().running > 0 && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 25));
      expect(exits).toHaveLength(1);
      expect(exits[0]!.verified).toBe(true);
      expect(existsSync(exits[0]!.scratchDir!)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an unreachable Docker daemon is not evidence that a container is gone", async () => {
    expect(await containerGone("/nonexistent/docker-cli", "ork-artifact-preview-x")).toBe(false);
  });
});

/** A supervised job double whose exit is unverified until `reapAfter` reap attempts. */
function fakeSupervise(plan: { reapAfter: number | null; reaps: { count: number } }) {
  return (): SupervisedJob => {
    const outcome: SupervisedOutcome = {
      type: "result",
      result: {
        ok: true,
        kind: "mermaid",
        browserBuild: "fake/1",
        diagnostics: [],
        blockedRequests: {},
        captures: [],
        rendererBundleHash: mermaidRendererBundleHash(),
        svg: '<svg xmlns="http://www.w3.org/2000/svg"><g><rect width="1" height="1"/></g></svg>',
        diagramType: "flowchart",
        edges: 0,
      },
    };
    const exited: ExitReport = { verified: plan.reapAfter === 0, pids: [], browserPid: null };
    return {
      outcome: Promise.resolve(outcome),
      exited: Promise.resolve(exited),
      cancel: () => undefined,
      browserPid: () => null,
      workerPid: () => null,
      scratchDir: () => null,
      reap: async () => {
        plan.reaps.count++;
        return plan.reapAfter !== null && plan.reaps.count >= plan.reapAfter;
      },
    };
  };
}

async function until(predicate: () => boolean, ms = 5_000) {
  const deadline = Date.now() + ms;
  while (!predicate() && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  return predicate();
}

describe("capacity after an unverified worker exit", () => {
  test("the slot is quarantined and counted until the reaper confirms the worker is gone", async () => {
    const reaps = { count: 0 };
    const exits: boolean[] = [];
    const target = create({
      admission: { runningGlobal: 1, runningPerEnvironment: 1 },
      reaperDelaysMs: [30, 30, 30, 30, 30],
      supervise: fakeSupervise({ reapAfter: 3, reaps }),
      onWorkerExit: (report) => exits.push(report.verified),
    });
    const first = await target.run(
      { kind: "mermaid", source: "a", theme: "light" },
      scope("env-q"),
      new AbortController().signal,
    );
    expect(first.ok).toBe(true);
    // Immediately after the unverified exit the slot is still held.
    expect(target.stats()).toMatchObject({ running: 1, quarantined: 1, unverifiedExits: 1 });
    expect(target.status()).toMatchObject({ available: false, quarantinedWorkers: 1 });
    expect(target.status().reason).toContain("could not be verified");

    // A second job waits for the slot instead of running beside the unverified worker.
    const second = target.run(
      { kind: "mermaid", source: "b", theme: "light" },
      scope("env-other"),
      new AbortController().signal,
    );
    expect(target.stats().queued).toBe(1);
    // reapAfter: 3 → the third reap confirms the first worker; the second job
    // then runs (its own exit is also unverified and needs further reaps).
    expect(await second).toMatchObject({ ok: true });
    expect(reaps.count).toBeGreaterThanOrEqual(3);
    expect(exits[0]).toBe(true);
    expect(await until(() => target.stats().running === 0)).toBe(true);
    expect(target.stats().quarantined).toBe(0);
    expect(target.status()).toMatchObject({ available: true });
    expect(target.status().quarantinedWorkers).toBeUndefined();
  });

  test("quarantined slots keep polling after the initial retry burst until Docker recovers", async () => {
    const reaps = { count: 0 };
    const exits: boolean[] = [];
    const target = create({
      admission: { runningGlobal: 1, runningPerEnvironment: 1 },
      reaperDelaysMs: [10, 10, 10],
      reaperPollMs: 120,
      supervise: fakeSupervise({ reapAfter: 4, reaps }),
      onWorkerExit: (report) => exits.push(report.verified),
    });
    await target.run(
      { kind: "mermaid", source: "a", theme: "light" },
      scope("env-g"),
      new AbortController().signal,
    );
    expect(await until(() => reaps.count === 3)).toBe(true);
    expect(exits).toEqual([]);
    expect(target.stats()).toMatchObject({ running: 1, quarantined: 1 });
    expect(target.status()).toMatchObject({ available: false, quarantinedWorkers: 1 });
    // Further work is queued (and eventually times out), never run beside it.
    const blocked = target.run(
      { kind: "mermaid", source: "b", theme: "light" },
      scope("env-h"),
      new AbortController().signal,
    );
    expect(target.stats()).toMatchObject({ queued: 1, running: 1 });
    expect((await blocked).ok).toBe(true);
    expect(await until(() => target.stats().running === 0)).toBe(true);
    expect(exits.every(Boolean)).toBe(true);
    expect(reaps.count).toBeGreaterThan(3);
  });
});

describe("closing the runner", () => {
  /**
   * Runs `close` while recording every 10 s timer it arms and every handle it
   * clears. A bound timer left pending keeps the backend process alive for its
   * full 10 s after every worker has already exited.
   */
  async function closeTrackingBoundTimer(close: () => Promise<void>) {
    const armed: unknown[] = [];
    const cleared = new Set<unknown>();
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const arm = spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: TimerHandler,
      delay?: number,
      ...args: unknown[]
    ) => {
      const handle = realSetTimeout(handler as () => void, delay, ...args);
      if (delay === 10_000) armed.push(handle);
      return handle;
    }) as unknown as typeof setTimeout);
    const clear = spyOn(globalThis, "clearTimeout").mockImplementation(((
      handle?: Parameters<typeof clearTimeout>[0],
    ) => {
      cleared.add(handle);
      realClearTimeout(handle);
    }) as typeof clearTimeout);
    try {
      await close();
    } finally {
      arm.mockRestore();
      clear.mockRestore();
    }
    return { armed, cleared };
  }

  test("an idle runner clears its shutdown bound timer once close settles", async () => {
    const target = create();
    const { armed, cleared } = await closeTrackingBoundTimer(() => target.close());
    expect(armed).toHaveLength(1);
    expect(cleared.has(armed[0])).toBe(true);
  });

  test("clears the shutdown bound timer once a running worker's exit settles", async () => {
    let resolveOutcome!: (outcome: SupervisedOutcome) => void;
    let resolveExited!: (report: ExitReport) => void;
    const exited = new Promise<ExitReport>((resolve) => {
      resolveExited = resolve;
    });
    const target = create({
      supervise: (): SupervisedJob => ({
        outcome: new Promise<SupervisedOutcome>((resolve) => {
          resolveOutcome = resolve;
        }),
        exited,
        cancel: () => {
          resolveOutcome({ type: "cancelled" });
          queueMicrotask(() => resolveExited({ verified: true, pids: [], browserPid: null }));
        },
        browserPid: () => null,
        workerPid: () => null,
        scratchDir: () => null,
        reap: async () => true,
      }),
    });
    const probing = target.probe(true);
    expect(await until(() => resolveOutcome !== undefined)).toBe(true);
    const { armed, cleared } = await closeTrackingBoundTimer(() => target.close());
    expect(armed).toHaveLength(1);
    expect(cleared.has(armed[0])).toBe(true);
    expect((await probing).available).toBe(false);
  });

  test("does not launch a worker when Docker inspection finishes after close", async () => {
    const inspection = Promise.withResolvers<{ code: number | null; stdout: string }>();
    const inspect = spyOn(supervisor, "runDocker").mockImplementation(() => inspection.promise);
    let launches = 0;
    const target = create({
      isolation: "container",
      container: { docker: "/fixture/docker", image: "fixture-image", user: "1000" },
      supervise: () => {
        launches++;
        throw new Error("worker launched after close");
      },
    });
    try {
      const probing = target.probe(true);
      expect(inspect).toHaveBeenCalledWith("/fixture/docker", [
        "image",
        "inspect",
        "--format",
        "{{.Id}}",
        "fixture-image",
      ]);
      await target.close();
      inspection.resolve({ code: 0, stdout: "sha256:fixture" });
      expect((await probing).available).toBe(false);
      expect(launches).toBe(0);
    } finally {
      inspection.resolve({ code: 0, stdout: "sha256:fixture" });
      inspect.mockRestore();
    }
  });

  test("cancels a running probe and waits for its worker's exit", async () => {
    let cancelled = false;
    let resolveOutcome!: (outcome: SupervisedOutcome) => void;
    let resolveExited!: (report: ExitReport) => void;
    let exitSeen = false;
    const exited = new Promise<ExitReport>((resolve) => {
      resolveExited = resolve;
    });
    void exited.then(() => {
      exitSeen = true;
    });
    const target = create({
      supervise: (): SupervisedJob => ({
        outcome: new Promise<SupervisedOutcome>((resolve) => {
          resolveOutcome = resolve;
        }),
        exited,
        cancel: () => {
          cancelled = true;
          resolveOutcome({ type: "cancelled" });
          // The verified exit, which removes the scratch, lands a little later.
          setTimeout(() => resolveExited({ verified: true, pids: [], browserPid: null }), 20);
        },
        browserPid: () => null,
        workerPid: () => null,
        scratchDir: () => null,
        reap: async () => true,
      }),
    });
    const probing = target.probe(true);
    expect(await until(() => resolveOutcome !== undefined)).toBe(true);

    let closed = false;
    const closing = target.close().then(() => {
      closed = true;
    });
    expect(cancelled).toBe(true);
    expect(closed).toBe(false);
    await closing;
    expect(exitSeen).toBe(true);
    expect((await probing).available).toBe(false);
  });
});

describe("an interactive preview ended by its whole time limit", () => {
  const errorOf = async (outcome: SupervisedOutcome) => {
    const target = create({
      allowProcessInteractive: true,
      supervise: (): SupervisedJob => ({
        outcome: Promise.resolve(outcome),
        exited: Promise.resolve({ verified: true, pids: [], browserPid: null }),
        cancel: () => undefined,
        browserPid: () => null,
        workerPid: () => null,
        scratchDir: () => null,
        reap: async () => true,
      }),
    });
    const result = await target.run(
      {
        kind: "html-interactive",
        preparedDocument: "<!doctype html><p>x</p>",
        contentSecurityPolicy: "default-src 'none'; sandbox allow-scripts",
        profile: DEFAULT_PREVIEW_PROFILE,
        probes: [
          { op: "wait-visible", target: "total" },
          { op: "set-number", target: "minutes", value: 0 },
        ],
      },
      scope(),
      new AbortController().signal,
    );
    if (result.ok) throw new Error("the preview passed");
    return result.error;
  };

  test("names the probe step it was on, and advises another preview", async () => {
    const error = await errorOf({ type: "timeout", phase: "wall", probeIndex: 1 });
    expect(error).toMatchObject({
      code: "render_timeout",
      resource: "wall",
      retryClass: "after-refresh",
      message:
        'The preview worker exceeded 30000 ms during probe 1 (set-number on "minutes") and was terminated',
    });
    expect(nextAfterPreview({ error })).toBe("preview_artifact");
  });

  test("names no step outside the probes", async () => {
    const error = await errorOf({ type: "timeout", phase: "wall" });
    expect(error).toMatchObject({
      code: "render_timeout",
      resource: "wall",
      message: "The preview worker exceeded 30000 ms and was terminated",
    });
  });

  test.each([
    { page: "was not at fault", retryClass: "after-refresh", next: "preview_artifact" },
    { page: "also raised errors", retryClass: undefined, next: "update_artifact" },
  ] as const)(
    "a worker that ran out of time on a page that $page points at $next",
    async ({ retryClass, next }) => {
      const error = await errorOf({
        type: "result",
        result: {
          ok: false,
          kind: "html-interactive",
          failure: {
            code: "render_timeout",
            message: "The preview ran out of time during probe 1",
            resource: "probes",
            ...(retryClass ? { retryClass } : {}),
          },
          browserBuild: "fake/1",
          pageRendering: PAGE_RENDERING_VERSION,
          diagnostics: [],
          blockedRequests: {},
          captures: [],
        },
      });
      expect(error).toMatchObject({ code: "render_timeout", resource: "probes" });
      expect(error.retryClass).toBe(retryClass ?? "after-edit");
      expect(nextAfterPreview({ error })).toBe(next);
    },
  );
});

describe("Mermaid math labels", () => {
  test("detects $$…$$ outside comments", () => {
    expect(detectMermaidMathLabels('flowchart LR\n  A["$$x^2$$"] --> B')).toEqual({
      line: 2,
      column: 6,
    });
    expect(detectMermaidMathLabels('flowchart LR\n  A["$$\n  x$$"] --> B')).toEqual({
      line: 2,
      column: 6,
    });
    expect(detectMermaidMathLabels("flowchart LR\n  %% $$x$$ in a comment\n  A --> B")).toBeNull();
    expect(detectMermaidMathLabels("flowchart LR\n  A[costs $5] --> B[$$ only once]")).toBeNull();
  });

  test("the runner refuses them with math_labels_unsupported before starting a worker", async () => {
    const exits: unknown[] = [];
    const target = create({ onWorkerExit: (report) => exits.push(report) });
    const result = await target.run(
      { kind: "mermaid", source: 'flowchart LR\n  A["$$\\frac{a}{b}$$"] --> B', theme: "light" },
      scope(),
      new AbortController().signal,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({ code: "validation_failed", resource: "math-labels" });
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        severity: "error",
        code: MERMAID_MATH_LABELS_UNSUPPORTED,
        location: "line 2:6",
      }),
    ]);
    expect(exits).toHaveLength(0);
  });
});

describe("scratch left by a stop", () => {
  // Content-free evidence for #1425: whether production previews leave
  // scratch behind for startup recovery.
  for (const [label, kept, expected] of [
    ["an unverified worker's scratch is counted", true, 1],
    ["scratch that is already gone is not", false, 0],
  ] as const) {
    test(label, async () => {
      const scratch = mkdtempSync(path.join(tmpdir(), "ork-isolation-left-"));
      if (!kept) rmSync(scratch, { recursive: true, force: true });
      const warnings: unknown[][] = [];
      try {
        const supervise = fakeSupervise({ reapAfter: null, reaps: { count: 0 } });
        const target = create({
          admission: { runningGlobal: 1, runningPerEnvironment: 1 },
          reaperDelaysMs: [60_000],
          supervise: () => ({ ...supervise(), scratchDir: () => scratch }),
          logger: { warn: (...args: unknown[]) => warnings.push(args) },
        });
        const result = await target.run(
          { kind: "mermaid", source: "a", theme: "light" },
          scope("env-left"),
          new AbortController().signal,
        );
        expect(result.ok).toBe(true);
        expect(target.stats().quarantined).toBe(1);
        await target.close();
        const left = warnings.filter(([message]) =>
          String(message).includes("worker scratch left for startup recovery"),
        );
        expect(left).toEqual(
          expected ? [[left[0]![0], { count: expected, isolation: "process" }]] : [],
        );
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });
  }
});
