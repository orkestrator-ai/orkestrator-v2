/**
 * Probe steps against real Chromium: a stalled browser is not a faulty page,
 * and a faulty page is still named as one. Skipped (with the reason printed)
 * when no Chromium executable is found.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chromium, type Browser, type Page } from "playwright-core";

import type { ArtifactProbeV1 } from "@orkestrator/protocol/transcript-artifacts";

import { resolveDesignChromiumPath } from "../design/index.js";
import { runProbes } from "./preview-probes.js";

const CHROMIUM = resolveDesignChromiumPath();
if (!CHROMIUM)
  console.warn(
    "[preview-probes.test] skipped: no Chromium executable (set ORKESTRATOR_DESIGN_CHROMIUM_PATH)",
  );

/** Far more than a step needs, so reaching it means the step's own limit did not end it. */
const WHOLE_LIMIT_MS = 60_000;
const SET_MINUTES: ArtifactProbeV1 = { op: "set-number", target: "minutes", value: 0 };
const INPUT = '<input type="number" value="12" data-artifact-test="minutes">';

describe.skipIf(!CHROMIUM)("probe steps in Chromium", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: CHROMIUM!, headless: true });
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
  });

  async function withPage(html: string, run: (page: Page) => Promise<void>) {
    const page = await browser.newPage();
    try {
      await page.setContent(`<!doctype html><html><body>${html}</body></html>`);
      await run(page);
    } finally {
      await page.close();
    }
  }

  /** PIDs of this test's own browser's renderers, as the browser itself reports them. */
  async function rendererPids(): Promise<number[]> {
    const session = await browser.newBrowserCDPSession();
    try {
      const { processInfo } = await session.send("SystemInfo.getProcessInfo");
      return processInfo.filter((entry) => entry.type === "renderer").map((entry) => entry.id);
    } finally {
      await session.detach();
    }
  }
  const signal = (pids: number[], name: "SIGSTOP" | "SIGCONT") => {
    for (const pid of pids) process.kill(pid, name);
  };
  const once = (remainingMs = WHOLE_LIMIT_MS, stepMs = 2_000) => ({
    stepMs,
    remainingMs: () => remainingMs,
  });

  test("a browser that gets no processor for longer than the step limit does not fail the step", async () => {
    await withPage(INPUT, async (page) => {
      const pids = await rendererPids();
      expect(pids.length).toBeGreaterThan(0);
      signal(pids, "SIGSTOP");
      const resume = setTimeout(() => signal(pids, "SIGCONT"), 2_600);
      try {
        const outcome = await runProbes(page, [SET_MINUTES], once());
        expect(outcome.diagnostics).toEqual([]);
        expect(outcome).toMatchObject({ passed: true, outOfTime: false });
        expect(outcome.results[0]).toMatchObject({ status: "passed", observed: 0 });
      } finally {
        clearTimeout(resume);
        signal(pids, "SIGCONT");
      }
    });
  }, 120_000);

  test("a browser that stays stalled is ended by the whole limit, and not blamed on the page", async () => {
    await withPage(INPUT, async (page) => {
      const pids = await rendererPids();
      signal(pids, "SIGSTOP");
      try {
        const outcome = await runProbes(
          page,
          [SET_MINUTES, { op: "expect-number", target: "minutes", equals: 0 }],
          once(1_500, 300),
        );
        expect(outcome).toMatchObject({ passed: false, outOfTime: true });
        expect(outcome.results.map((entry) => entry.status)).toEqual(["failed", "skipped"]);
        expect(outcome.results[0]!.errorCode).toBe("out_of_time");
        expect(outcome.diagnostics[0]).toMatchObject({
          code: "probe_out_of_time",
          location: "probes[0]",
        });
        expect(outcome.diagnostics[0]!.message).toStartWith(
          'Probe 0 (set-number on "minutes"): The preview reached its whole time limit',
        );
      } finally {
        signal(pids, "SIGCONT");
      }
    });
  }, 120_000);

  test.each([
    {
      name: "a disabled control",
      html: '<input type="number" disabled data-artifact-test="minutes">',
      probe: SET_MINUTES,
      why: "the element is disabled",
    },
    {
      name: "a read-only control",
      html: '<input type="number" readonly data-artifact-test="minutes">',
      probe: SET_MINUTES,
      why: "the element is read-only",
    },
    {
      name: "a hidden control",
      html: '<button hidden data-artifact-test="go">go</button>',
      probe: { op: "click", target: "go" } as const,
      why: "the element is not visible",
    },
    {
      name: "a covered control",
      html: '<button data-artifact-test="go">go</button><div style="position:fixed;inset:0"></div>',
      probe: { op: "click", target: "go" } as const,
      why: "something may cover the element",
    },
  ])(
    "$name still fails at the step limit, with the reason",
    async ({ html, probe, why }) => {
      await withPage(html, async (page) => {
        const outcome = await runProbes(page, [probe], once(WHOLE_LIMIT_MS, 500));
        expect(outcome).toMatchObject({ passed: false, outOfTime: false });
        expect(outcome.results[0]!.errorCode).toBe("action_failed");
        expect(outcome.diagnostics[0]!.message).toStartWith(
          `Probe 0 (${probe.op} on "${probe.target}"): The page was responding`,
        );
        expect(outcome.diagnostics[0]!.message).toContain(why);
      });
    },
    120_000,
  );

  test("an element that never shows fails wait-visible with the time the probe asked for", async () => {
    await withPage("<p>empty</p>", async (page) => {
      const outcome = await runProbes(
        page,
        [{ op: "wait-visible", target: "later", timeoutMs: 300 }],
        once(),
      );
      expect(outcome.results[0]!.errorCode).toBe("not_visible");
      expect(outcome.diagnostics[0]!.message).toBe(
        'Probe 0 (wait-visible on "later"): data-artifact-test="later" was not visible within 300 ms',
      );
    });
  }, 120_000);

  test("a page that hangs in its own script is stopped by its processor time", async () => {
    await withPage(
      '<button data-artifact-test="go" onclick="for(;;){}">go</button>',
      async (page) => {
        const outcome = await runProbes(
          page,
          [{ op: "click", target: "go" }],
          once(WHOLE_LIMIT_MS, 500),
        );
        expect(outcome).toMatchObject({ passed: false, outOfTime: false });
        expect(outcome.results[0]!.errorCode).toBe("step_timeout");
        expect(outcome.diagnostics[0]!.message).toStartWith(
          'Probe 0 (click on "go"): The page stopped responding',
        );
      },
    );
  }, 120_000);
});
