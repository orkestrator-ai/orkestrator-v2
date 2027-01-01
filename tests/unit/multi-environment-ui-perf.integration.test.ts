import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, existsSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "@playwright/test";
import { REACHABILITY_DIALOG } from "../../e2e/agent-testing/electron-startup-dialogs";
import {
  dismissDialogs,
  expandProbeProject,
  loadLimitSeconds,
  loadScript,
  measureStatus,
  parseOptions,
  STOP_FILE,
  stopLoadScript,
  watchWindow,
} from "../../e2e/perf/multi-environment-ui-perf";

describe("probe options", () => {
  const parse = (...args: string[]) => parseOptions(["--profile", "test", ...args]);
  test("retains repeated phases and accepts boundary values", () => {
    expect(parse("--phases", "busy,busy,idle").phases).toEqual(["busy", "busy", "idle"]);
    for (const flag of ["--workers", "--memory-mib", "--status-cycles", "--settle-seconds"]) {
      expect(() => parse(flag, "0")).not.toThrow();
      expect(() => parse(flag, "-1")).toThrow("at least 0");
    }
    for (const flag of ["--environments", "--switches", "--watch-seconds"]) {
      expect(() => parse(flag, "1")).not.toThrow();
      expect(() => parse(flag, "0")).toThrow("at least 1");
    }
  });
  test("rejects unknown, missing, fractional and invalid phase values", () => {
    expect(() => parse("--wat")).toThrow("Unknown option");
    expect(() => parse("--workers")).toThrow("needs a value");
    for (const value of ["1.5", "NaN", "Infinity"])
      expect(() => parse("--workers", value)).toThrow();
    expect(() => parse("--phases", "")).toThrow("at least one phase");
    expect(() => parse("--phases", "idle,wat")).toThrow("expects idle,busy");
  });
});

test("generated workload waits for CPU, memory and churn workers before a consecutive phase", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ui-load-test-"));
  const token = path.join(root, "stop");
  const rewrite = (script: string) => script.replaceAll(STOP_FILE, token);
  try {
    for (let phase = 0; phase < 2; phase++) {
      rmSync(token, { force: true });
      rmSync(token + ".done", { force: true });
      const child = spawn("sh", ["-c", rewrite(loadScript(1, 1, 180))], {
        cwd: root,
        stdio: "ignore",
      });
      const exit = new Promise<number | null>((resolve) => child.once("exit", resolve));
      try {
        const deadline = Date.now() + 3000;
        while (!existsSync(path.join(root, "ui-load-churn.txt"))) {
          if (Date.now() > deadline) throw new Error("churn did not start");
          await Bun.sleep(10);
        }
        expect(spawnSync("sh", ["-c", rewrite(stopLoadScript())], { timeout: 15000 }).status).toBe(
          0,
        );
        expect(await exit).toBe(0);
        expect(existsSync(path.join(root, "ui-load-churn.txt"))).toBe(false);
        expect(existsSync(token + ".done")).toBe(true);
      } finally {
        // Ensure even a failed assertion tells every generated worker to stop.
        await Bun.write(token, "");
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);

test("generated workload ends by itself at its limit when nothing stops it", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ui-load-test-"));
  const token = path.join(root, "stop");
  const rewrite = (script: string) => script.replaceAll(STOP_FILE, token);
  const stop = () =>
    spawnSync("sh", ["-c", rewrite(stopLoadScript())], { encoding: "utf8", timeout: 15_000 });
  try {
    const start = Date.now();
    const child = spawn("sh", ["-c", rewrite(loadScript(1, 1, 3))], { cwd: root, stdio: "ignore" });
    // The script waits for its CPU, memory and churn workers, so its exit means all ended.
    const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
    expect(code).toBe(0);
    // The limit counts whole seconds of the clock, so it can be up to one short.
    expect(Date.now() - start).toBeGreaterThanOrEqual(2_000);
    expect(existsSync(token)).toBe(false);
    expect(existsSync(path.join(root, "ui-load-churn.txt"))).toBe(false);
    // The run must not pass a phase whose load was gone as a loaded one.
    expect(stop()).toMatchObject({ status: 1, stdout: "expired\n" });
    // Stopping a load again that was stopped in time is no failure.
    writeFileSync(token, "");
    expect(stop()).toMatchObject({ status: 0, stdout: "" });
  } finally {
    writeFileSync(token, "");
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("the workload limit outlasts every deadline of a busy phase", () => {
  const options = parseOptions(["--profile", "test"]);
  const limit = loadLimitSeconds(options);
  expect(limit).toBe(2_217);
  expect(loadLimitSeconds({ ...options, statusCycles: 4 }) - limit).toBeGreaterThanOrEqual(240);
  expect(loadLimitSeconds({ ...options, switches: 40 }) - limit).toBeGreaterThanOrEqual(20 * 45);
  expect(loadLimitSeconds({ ...options, watchSeconds: 620 }) - limit).toBe(600);
  expect(loadLimitSeconds({ ...options, settleSeconds: 610 }) - limit).toBe(600);
});

// CI's test job installs no Playwright browsers (the runner image has Google
// Chrome), so launch whichever Chromium is present, as
// private-tmpdir-playwright.integration.test.ts does.
const CHROMIUM = [
  chromium.executablePath(),
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
].find((candidate) => existsSync(candidate));

/** Fails with the step's name if `work` has not settled within `ms`. */
async function withinStep<T>(step: string, work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${step} did not settle within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

describe.skipIf(!CHROMIUM)("in-page deadlines", () => {
  let browser: Browser;
  // On a loaded CI runner Chromium's first page can take longer than Bun's
  // five-second test timeout, which then tears the browser down for every
  // later case. Pay that start-up cost here, under a hook budget.
  // Bun reports a hook that runs out its budget only as this block's
  // "(unnamed)" hook, so a hung launch or close (case 2882) gives no clue
  // which step hung. Each step therefore has its own bound, together inside
  // the hook's budget, and fails with an error that names it.
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: CHROMIUM, timeout: 40_000 });
    await withinStep(
      "open the warm-up page",
      (async () => (await browser.newPage()).close())(),
      19_000,
    );
  }, 60_000);
  // Bun gives a hook without an explicit budget the five-second default, and
  // closing Chromium (every page, the browser process and its profile) can take
  // longer than that on a loaded host; the timeout is then reported as the
  // unnamed hook of this describe block (cases 2711 and 2882).
  afterAll(async () => {
    if (browser) await withinStep("close Chromium", browser.close(), 55_000);
  }, 60_000);
  test("dismisses dialogs that open over the workspace and reports their titles", async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(`
        <button id="row">row</button>
        <div role="alertdialog" aria-labelledby="t1" id="first">
          <h2 id="t1">Claude Code is not logged in</h2>
          <button onclick="document.getElementById('first').remove()">Continue without Claude</button>
        </div>
        <div role="dialog" id="second"><h2>Notice</h2></div>
        <script>
          document.addEventListener("keydown", (event) => {
            if (event.key === "Escape") document.getElementById("second")?.remove();
          });
        </script>`);
      const dismissed: string[] = [];
      expect(await dismissDialogs(page, dismissed)).toBe(2);
      expect(dismissed).toEqual(["Claude Code is not logged in", "Notice"]);
      expect(await page.locator('[role="dialog"], [role="alertdialog"]').count()).toBe(0);
      // Nothing open: no work, nothing reported.
      expect(await dismissDialogs(page, dismissed)).toBe(0);
      expect(dismissed).toHaveLength(2);
      // A dialog that will not close is reported a bounded number of times.
      await page.setContent(`<div role="alertdialog"><h2>Stuck</h2></div>`);
      const stuck: string[] = [];
      expect(await dismissDialogs(page, stuck, 50)).toBe(5);
      expect(new Set(stuck)).toEqual(new Set(["Stuck"]));
    } finally {
      await page.close();
    }
  }, 60_000);
  for (const notice of [
    { title: REACHABILITY_DIALOG, label: "Close", role: "dialog" },
    {
      title: "Claude Code is not logged in",
      label: "Continue without Claude",
      role: "alertdialog",
    },
  ]) {
    test(`records a late "${notice.title}" dismissal during probe setup`, async () => {
      const page = await browser.newPage();
      try {
        await page.setContent(`
          <nav id="sidebar">
            <button id="expand">Expand project demo</button>
            <button id="entry" hidden>demo-environment</button>
          </nav>
          <dialog id="notice" role="${notice.role}" aria-labelledby="title">
            <h2 id="title">${notice.title}</h2>
            <button id="dismiss">${notice.label}</button>
          </dialog>
          <script>
            const sidebar = document.getElementById("sidebar");
            const notice = document.getElementById("notice");
            document.getElementById("dismiss").onclick = () => {
              notice.close();
              sidebar.removeAttribute("aria-hidden");
            };
            document.getElementById("expand").onclick = (event) => {
              event.currentTarget.remove();
              document.getElementById("entry").hidden = false;
              sidebar.setAttribute("aria-hidden", "true");
              notice.showModal();
            };
          </script>`);
        const dismissed: string[] = [];
        await expandProbeProject(page, "demo-environment", dismissed);
        await page.getByRole("button", { name: "demo-environment" }).click({ timeout: 1_000 });
        expect(dismissed).toEqual([notice.title]);
      } finally {
        await page.close();
      }
    }, 70_000);
  }
  for (const stalled of ["headers", "body", "failure"] as const) {
    test(`cleans up watch and status observers for stalled ${stalled}`, async () => {
      const page = await browser.newPage();
      try {
        await page.evaluate((stalled) => {
          const probe = {
            longTasks: [],
            slowEvents: [],
            aborted: 0,
            pendingFrames: new Set<number>(),
          };
          const request = window.requestAnimationFrame.bind(window);
          const cancel = window.cancelAnimationFrame.bind(window);
          window.requestAnimationFrame = (callback) => {
            const id = request((time) => {
              probe.pendingFrames.delete(id);
              callback(time);
            });
            probe.pendingFrames.add(id);
            return id;
          };
          window.cancelAnimationFrame = (id) => {
            probe.pendingFrames.delete(id);
            cancel(id);
          };
          Object.assign(window, { __uiLoadProbe: probe });
          window.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
            const signal = init!.signal!;
            const pending = () =>
              new Promise<never>((_resolve, reject) => {
                signal.addEventListener(
                  "abort",
                  () => {
                    probe.aborted++;
                    reject(new Error("aborted"));
                  },
                  { once: true },
                );
              });
            if (stalled === "failure") throw new Error("network failed");
            if (stalled === "headers") return pending();
            return { ok: true, text: pending } as unknown as Response;
          }) as typeof window.fetch;
        }, stalled);
        const start = Date.now();
        const watch = await watchWindow(page, 80, "project");
        expect(watch.invokeMs).toContain(null);
        expect(
          await page.evaluate(
            () =>
              (window as unknown as { __uiLoadProbe: { pendingFrames: Set<number> } }).__uiLoadProbe
                .pendingFrames.size,
          ),
        ).toBe(0);
        const result = await measureStatus(
          page,
          { id: "env", name: "env" },
          "stop_environment",
          80,
        );
        expect(result.ok).toBe(false);
        expect(result.visibleMs).toBeNull();
        expect(
          await page.evaluate(
            () =>
              (window as unknown as { __uiLoadProbe: { pendingFrames: Set<number> } }).__uiLoadProbe
                .pendingFrames.size,
          ),
        ).toBe(0);
        expect(Date.now() - start).toBeLessThan(3000);
        if (stalled !== "failure") {
          expect(
            await page.evaluate(
              () =>
                (window as unknown as { __uiLoadProbe: { aborted: number } }).__uiLoadProbe.aborted,
            ),
          ).toBe(2);
        }
      } finally {
        await page.close();
      }
    }, 30_000);
  }
  // A renderer starved past the whole window before the loops first run (a
  // loaded CI runner) once produced a window with no invokes at all.
  test("records a missed invoke and the timer lag when startup outlasts the window", async () => {
    const page = await browser.newPage();
    try {
      await page.evaluate(() => {
        const probe = { longTasks: [], slowEvents: [], requests: 0 };
        Object.assign(window, { __uiLoadProbe: probe });
        window.fetch = (async () => {
          probe.requests++;
          return new Response("[]");
        }) as unknown as typeof window.fetch;
        const request = window.requestAnimationFrame.bind(window);
        let stalled = false;
        // watchWindow asks for its first frame right after taking its start.
        window.requestAnimationFrame = (callback) => {
          if (!stalled) {
            stalled = true;
            const end = performance.now() + 120;
            while (performance.now() < end) {
              // Hold the renderer past the 80 ms window.
            }
          }
          return request(callback);
        };
      });
      const watch = await watchWindow(page, 80, "project");
      expect(watch.invokeMs).toEqual([null]);
      expect(watch.timerLagMs).toHaveLength(1);
      expect(watch.timerLagMs[0]).toBeGreaterThanOrEqual(40);
      expect(await page.evaluate(() => Reflect.get(window, "__uiLoadProbe").requests)).toBe(0);
    } finally {
      await page.close();
    }
  }, 30_000);

  test("aborts a pending invoke at the original window deadline", async () => {
    const page = await browser.newPage();
    try {
      await page.clock.install({ time: 0 });
      await page.clock.pauseAt(1000);
      await page.evaluate(() => {
        const { promise: started, resolve: markStarted } = Promise.withResolvers<void>();
        const probe = { longTasks: [], slowEvents: [], started, aborted: false };
        Object.assign(window, { __uiLoadProbe: probe });
        const now = performance.now.bind(performance);
        const requestFrame = window.requestAnimationFrame.bind(window);
        window.requestAnimationFrame = (callback) => {
          // Simulate startup consuming 40 ms without dispatching any timers.
          performance.now = () => now() + 40;
          return requestFrame(callback);
        };
        window.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init!.signal!.addEventListener("abort", () => {
              probe.aborted = true;
              reject(init!.signal!.reason);
            });
            markStarted();
          })) as unknown as typeof window.fetch;
      });
      const watch = watchWindow(page, 80, "project");
      void watch.catch(() => {});
      await page.evaluate(() => Reflect.get(window, "__uiLoadProbe").started);
      await page.clock.runFor(39);
      expect(await page.evaluate(() => Reflect.get(window, "__uiLoadProbe").aborted)).toBe(false);
      await page.clock.runFor(1);
      expect(await page.evaluate(() => Reflect.get(window, "__uiLoadProbe").aborted)).toBe(true);
      expect((await watch).invokeMs).toEqual([null]);
    } finally {
      await page.close();
    }
  }, 30_000);
});
