import { describe, expect, mock, spyOn, test } from "bun:test";

import { chromium } from "playwright-core";

import { DEFAULT_PREVIEW_PROFILE } from "@orkestrator/protocol/transcript-artifacts-validation";

import { resolveDesignChromiumPath } from "../design/index.js";
import { runWorkerJob } from "./preview-jobs.js";
import { collectTree, listProcesses } from "./preview-process-tree.js";
import type { WorkerJobPackage } from "./preview-worker-protocol.js";

const PROBE: WorkerJobPackage = {
  v: 1,
  job: { kind: "probe" },
  limits: { readinessMs: 2_000, mermaidRenderMs: 2_000, probeStepMs: 1_000, workerWallMs: 5_000 },
};

describe("preview worker launch failures", () => {
  test.each([
    {
      error:
        "browserType.launchServer: [ERROR:net/socket/unix_domain_server_socket_posix.cc:117] Socket path too long: /tmp/worker/SingletonSocket",
      message:
        "Chromium could not start in the preview worker: its temporary directory path is too long for Chromium's socket",
    },
    {
      error: "browserType.launchServer: Chromium sandboxing failed!",
      message: "Chromium could not start with its sandbox enabled in the preview worker",
    },
  ])("reports the cause of $error", async ({ error, message }) => {
    const launch = spyOn(chromium, "launchServer").mockRejectedValue(new Error(error));
    const emit = mock(() => {});
    try {
      const result = await runWorkerJob(PROBE, emit);
      expect(result).toMatchObject({
        ok: false,
        kind: "probe",
        failure: { code: "renderer_unavailable", message, resource: "browser-launch" },
      });
      expect(launch).toHaveBeenCalledTimes(1);
      expect(launch).toHaveBeenCalledWith(expect.objectContaining({ chromiumSandbox: true }));
      expect(emit).not.toHaveBeenCalled();
    } finally {
      launch.mockRestore();
    }
  });
});

const CHROMIUM = resolveDesignChromiumPath();
if (!CHROMIUM)
  console.warn(
    "[preview-jobs.test] browser cases skipped: no Chromium executable (set ORKESTRATOR_DESIGN_CHROMIUM_PATH)",
  );

describe.skipIf(!CHROMIUM)("the whole time limit during the probes", () => {
  test("a page that never gets to run again ends inside it, and the result names the step", async () => {
    const workerWallMs = 15_000;
    let browserPid = 0;
    let stalled: number[] = [];
    const signal = (name: "SIGSTOP" | "SIGCONT") => {
      for (const pid of stalled) {
        try {
          process.kill(pid, name);
        } catch {
          // The job ended its browser.
        }
      }
    };
    const started = Date.now();
    try {
      const result = await runWorkerJob(
        {
          v: 1,
          job: {
            kind: "html-interactive",
            // Ready at once: this page stands in for a prepared document.
            preparedDocument:
              '<!doctype html><p data-artifact-test="title">Title</p><input type="number" value="12" data-artifact-test="minutes"><script>window.postMessage({ channel: "orkestrator-artifact", type: "ready" }, "*")</script>',
            contentSecurityPolicy: "default-src 'none'; script-src 'unsafe-inline'",
            profile: DEFAULT_PREVIEW_PROFILE,
            theme: { tokens: {} },
            probes: [
              { op: "expect-text", target: "title", equals: "Title" },
              { op: "set-number", target: "minutes", value: 0 },
              { op: "expect-number", target: "minutes", equals: 0 },
            ],
          },
          limits: { readinessMs: 12_000, mermaidRenderMs: 2_000, probeStepMs: 300, workerWallMs },
          executablePath: CHROMIUM!,
        },
        async (event) => {
          if (event.t === "launched") browserPid = event.browserPid!;
          // Only the processes of the browser this job started.
          if (event.t === "phase" && event.phase === "capturing")
            stalled = collectTree(await listProcesses(), [browserPid]).map((entry) => entry.pid);
          if (event.t === "phase" && event.phase === "probe" && event.index === 1)
            signal("SIGSTOP");
        },
        started,
      );
      expect(stalled.length).toBeGreaterThan(1);
      expect(result).toMatchObject({
        ok: false,
        failure: {
          code: "render_timeout",
          message:
            'The preview ran out of time during probe 1 (set-number on "minutes"); the page was not found to be at fault',
          resource: "probes",
        },
      });
      expect(result.probeResults?.map((entry) => entry.status)).toEqual([
        "passed",
        "failed",
        "skipped",
      ]);
      expect(result.diagnostics.map((entry) => entry.code)).toContain("probe_out_of_time");
      // Past this the supervisor would have ended the worker, and its answer would be lost.
      expect(Date.now() - started).toBeLessThan(workerWallMs);
    } finally {
      signal("SIGCONT");
    }
  }, 60_000);
});
